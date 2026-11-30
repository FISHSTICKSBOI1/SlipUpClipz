'use strict'

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
const { fail } = require('./domain.cjs')
const { digest } = require('./reference-storage.cjs')

const aad = (target, hash, expiresAt) =>
  Buffer.from(JSON.stringify([target.objectKey, target.owner, target.writeId, hash, expiresAt]))

function encryptAudio(key, target, hash, expiresAt, bytes) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(target, hash, expiresAt))
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
}

function decryptAudio(key, target, hash, expiresAt, blob) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
    decipher.setAAD(aad(target, hash, expiresAt))
    decipher.setAuthTag(blob.subarray(-16))
    const bytes = Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()])
    if (digest(bytes) !== hash) fail('storage_unavailable', 503)
    return bytes
  } catch { fail('storage_unavailable', 503) }
}

function createBrokerOutputMedia(broker) {
  const target = (jobId, { owner, writeId, objectKey }) => ({ jobId, owner, writeId, objectKey })
  async function erase(binding, signal) {
    const { fenceId } = await broker.fence(binding, { signal })
    await broker.delete(binding, { fenceId, signal })
    const evidence = await broker.verifyErasure(binding, { fenceId, signal })
    if (!evidence.fenceActive || evidence.payloadsRemaining !== 0 || evidence.pendingUploads !== 0) {
      fail('storage_unavailable', 503)
    }
  }
  return Object.freeze({
    putOutput: (id, bytes, expiresAt, options) => broker.put(target(id, options), bytes,
      { expiresAt, sha256: options.resultSha256, signal: options.signal }),
    readOutput: (id, options) => broker.read(target(id, options), { signal: options.signal }),
    deleteOutput: (id, options) => options.writeId ? erase(target(id, options), options.signal) : undefined,
    async reconcileWrite(options) {
      await erase(target(options.jobId, options), options.signal)
      return { writeId: options.writeId, closed: true, fenced: true }
    },
  })
}

module.exports = { encryptAudio, decryptAudio, createBrokerOutputMedia }
