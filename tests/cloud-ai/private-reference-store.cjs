'use strict'

const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require('node:crypto')
const { CloudError } = require('../../netlify/lib/cloud-ai/domain.cjs')

// In-process test double. No network, credentials, public URLs or persistent key.
// Write and fence are serialized at their commit point even when a PUT is stalled.
function createPrivateReferenceStore({ beforePut, beforeDelete, beforeVerify } = {}) {
  const key = randomBytes(32)
  const objects = new Map()
  const fences = new Map()
  function scope({ referenceId, owner, objectKey, writeId }) {
    if (objectKey !== `tmp/references/${referenceId}` || !owner || !writeId) throw new CloudError('invalid_reference')
    return JSON.stringify([owner, objectKey, writeId])
  }
  function checkFence(id, fenceId) {
    if (!fenceId || fences.get(id) !== fenceId) throw new CloudError('invalid_reference')
  }
  return {
    objects,
    async put(target, audio) {
      const id = scope(target)
      await beforePut?.(target)
      const sha256 = createHash('sha256').update(audio).digest('hex')
      const existing = objects.get(id)
      if (fences.has(id) || (existing && existing.sha256 !== sha256)) throw new CloudError('reference_not_available', 409)
      const receipt = { ...target, sha256, durable: true, immutable: true }
      if (existing) return receipt
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(id))
      const sealed = Buffer.concat([cipher.update(audio), cipher.final()])
      objects.set(id, { sealed, iv, tag: cipher.getAuthTag(), sha256 })
      return receipt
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
      const id = scope(target)
      if (!fences.has(id)) fences.set(id, randomUUID())
      return { ...target, fenceId: fences.get(id), permanent: true, durable: true }
    },
    async delete(target, { fenceId }) {
      const id = scope(target)
      await beforeDelete?.(target)
      checkFence(id, fenceId)
      objects.delete(id)
    },
    async verifyErasure(target, { fenceId }) {
      const id = scope(target)
      await beforeVerify?.(target)
      checkFence(id, fenceId)
      // A paused client call has no staged payload. Its future commit checks
      // the fence, and this single-write mock has no multipart upload state.
      return { ...target, fenceId, fenceActive: true, payloadsRemaining: Number(objects.has(id)), pendingUploads: 0 }
    },
  }
}
module.exports = { createPrivateReferenceStore }
