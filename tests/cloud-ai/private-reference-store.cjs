'use strict'

const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto')
const { CloudError } = require('../../netlify/lib/cloud-ai/domain.cjs')

// In-process test double. No network, credentials, public URLs or persistent key.
// Write and fence are serialized at their commit point even when a PUT is stalled.
function createPrivateReferenceStore({ beforePut, beforeDelete } = {}) {
  const key = randomBytes(32)
  const objects = new Map()
  const fences = new Set()
  function scope({ referenceId, owner, objectKey, writeId }) {
    if (objectKey !== `tmp/references/${referenceId}` || !owner || !writeId) throw new CloudError('invalid_reference')
    return JSON.stringify([owner, objectKey, writeId])
  }
  return {
    objects,
    async put(target, audio) {
      const id = scope(target)
      await beforePut?.(target)
      if (fences.has(id) || objects.has(id)) throw new CloudError('reference_not_available', 409)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(id))
      const sealed = Buffer.concat([cipher.update(audio), cipher.final()])
      objects.set(id, { sealed, iv, tag: cipher.getAuthTag() })
      return { writeId: target.writeId, sha256: createHash('sha256').update(audio).digest('hex'), durable: true, immutable: true }
    },
    async read(target) {
      const id = scope(target), object = objects.get(id)
      if (!object || fences.has(id)) throw new CloudError('invalid_reference')
      const decipher = createDecipheriv('aes-256-gcm', key, object.iv)
      decipher.setAAD(Buffer.from(id))
      decipher.setAuthTag(object.tag)
      return Buffer.concat([decipher.update(object.sealed), decipher.final()])
    },
    async fence(target) {
      fences.add(scope(target))
      return { writeId: target.writeId, permanent: true, durable: true }
    },
    async delete(target) {
      const id = scope(target)
      await beforeDelete?.(target)
      if (!fences.has(id)) throw new CloudError('invalid_reference')
      objects.delete(id)
      return { writeId: target.writeId, absent: true }
    },
  }
}
module.exports = { createPrivateReferenceStore }
