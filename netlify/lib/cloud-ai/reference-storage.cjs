'use strict'

const { createHash } = require('node:crypto')
const { fail, identifier } = require('./domain.cjs')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

function referenceTarget(record) {
  const referenceId = identifier(record.referenceId)
  const objectKey = `tmp/references/${referenceId}`
  if (!uuid(record.writeId) || (record.objectKey !== undefined && record.objectKey !== objectKey)) {
    fail('invalid_reference')
  }
  return Object.freeze({ referenceId, owner: identifier(record.owner), writeId: record.writeId, objectKey })
}

function matches(receipt, target) {
  return receipt?.owner === target.owner && receipt.referenceId === target.referenceId &&
    receipt.writeId === target.writeId && receipt.objectKey === target.objectKey
}

// This validates the protocol of an injected trusted adapter. It cannot prove
// the adapter's backing store implements a durable fence or erasure.
function createReferenceStorage(storage, bounded, timeoutMs) {
  for (const name of ['put', 'read', 'fence', 'delete', 'verifyErasure']) {
    if (typeof storage[name] !== 'function') throw Error('Private reference storage is incomplete')
  }
  const io = (run, signal, ms = timeoutMs) => bounded(run, ms, 'storage_timeout', signal)
  const unavailable = () => fail('storage_unavailable', 503)
  return {
    async put(record, audio, { sha256, remainingMs, signal }) {
      const target = referenceTarget(record)
      const receipt = await io(abort => storage.put(target, audio, { signal: abort, sha256, expiresAt: record.expiresAt }),
        signal, Math.min(timeoutMs, remainingMs))
      if (!matches(receipt, target) || receipt.durable !== true || receipt.immutable !== true ||
        receipt.sha256 !== sha256) unavailable()
    },
    read(record, { signal }) {
      return io(abort => storage.read(referenceTarget(record), { signal: abort }), signal)
    },
    erase(record) {
      const target = referenceTarget(record)
      return io(async signal => {
        const fence = await storage.fence(target, { signal })
        if (signal.aborted) return
        if (!matches(fence, target) || !uuid(fence.fenceId) ||
          fence.permanent !== true || fence.durable !== true) unavailable()
        const { fenceId } = fence
        await storage.delete(target, { fenceId, signal })
        if (signal.aborted) return
        // A delete response or an ordinary read can hide retained payload
        // versions. Check authoritative storage under the same fence.
        const verified = await storage.verifyErasure(target, { fenceId, signal })
        if (!matches(verified, target) || verified.fenceId !== fenceId || verified.fenceActive !== true ||
          verified.payloadsRemaining !== 0 || verified.pendingUploads !== 0) unavailable()
      })
    },
  }
}

module.exports = { createReferenceStorage, digest }
