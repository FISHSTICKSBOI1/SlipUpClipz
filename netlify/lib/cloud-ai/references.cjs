'use strict'

const { createHash, randomUUID } = require('node:crypto')
const { CloudError, fail, identifier } = require('./domain.cjs')
const { inspectWav } = require('./wav.cjs')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const requestDigest = ({ text, refText }) => digest(JSON.stringify([text, refText]))
const objectKey = id => `tmp/references/${identifier(id)}`
const grantView = r => ({ referenceId: r.referenceId, consentId: r.consentId, sha256: r.sha256, expiresAt: r.expiresAt })
const identity = r => ({ referenceId: r.referenceId, owner: r.owner, writeId: r.writeId, objectKey: objectKey(r.referenceId) })

function createReferences({ port, storage, principal, bounded, now, policy }) {
  for (const operation of ['put', 'read', 'fence', 'delete']) {
    if (typeof storage[operation] !== 'function') throw Error('Private reference storage is incomplete')
  }
  for (const operation of ['issueReference', 'startReference', 'finishReference', 'retireReference',
    'dueReferences', 'acknowledgeReference', 'referenceForExecution', 'inspectStagedReference']) {
    if (typeof port[operation] !== 'function') throw Error('Reference repository is incomplete')
  }
  const io = (run, signal) => bounded(run, policy.storageTimeoutMs, 'storage_timeout', signal)

  async function cleanup(r) {
    const target = identity(r)
    const fence = await io(signal => storage.fence(target, { signal }))
    if (fence?.writeId !== target.writeId || fence.permanent !== true || fence.durable !== true) {
      fail('storage_unavailable', 503)
    }
    // Confirm deletion only after a permanent fence prevents a late PUT.
    const deleted = await io(signal => storage.delete(target, { signal }))
    if (deleted?.writeId !== target.writeId || deleted.absent !== true) fail('storage_unavailable', 503)
  }

  return {
    async authorizeReference(token, input) {
      const owner = await principal(token)
      const consentId = identifier(input?.consentId)
      if (!isDigest(input?.sha256) || !isDigest(input?.requestDigest)) fail('invalid_request')
      const at = now()
      return grantView(await port.issueReference({
        owner, consentId, sha256: input.sha256, requestDigest: input.requestDigest,
        referenceId: randomUUID(), writeId: randomUUID(), at, expiresAt: at + policy.referenceTtlMs,
      }))
    },
    async stageReference(token, referenceId, bytes, { signal } = {}) {
      const owner = await principal(token)
      identifier(referenceId)
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > 1048576) fail('invalid_audio')
      const audio = Buffer.from(bytes)
      const info = inspectWav(audio, { reference: true })
      const sha256 = digest(audio)
      if (signal?.aborted) fail('generation_stopped')
      const r = await port.startReference({ owner, referenceId, sha256, at: now() })
      if (r.state === 'ready') return
      const target = identity(r)
      try {
        const receipt = await bounded(abort => storage.put(target, audio, { signal: abort }),
          Math.min(policy.storageTimeoutMs, r.expiresAt - now()), 'storage_timeout', signal)
        if (receipt?.writeId !== target.writeId || receipt.durable !== true ||
          receipt.immutable !== true || receipt.sha256 !== sha256) fail('storage_unavailable', 503)
        if (signal?.aborted) fail('generation_stopped')
        await port.finishReference({ ...target, ...info, at: now() })
      } catch (error) {
        // If committing ready was uncertain, leave it retryable. Expiration
        // still owns every issued or attempted write.
        await port.retireReference({ owner, referenceId, writingOnly: true, at: now() }).catch(() => {})
        if (error instanceof CloudError) throw error
        fail('storage_unavailable', 503)
      }
    },
    async releaseUnclaimed(token, referenceId) {
      const owner = await principal(token)
      await port.retireReference({ owner, referenceId: identifier(referenceId), at: now() })
    },
    async readReferenceForExecution(input) {
      const r = await port.referenceForExecution({ ...input, at: now() })
      if (!r) fail('verified_permission_required', 403)
      const bytes = await io(signal => storage.read(identity(r), { signal }), input.signal)
      inspectWav(bytes, { reference: true })
      if (digest(bytes) !== r.sha256 || input.signal?.aborted ||
        !await port.referenceForExecution({ ...input, at: now() })) fail('verified_permission_required', 403)
      return bytes
    },
    cleanup,
    async sweep() {
      const due = await port.dueReferences({ at: now() })
      await Promise.all(due.map(async r => {
        try {
          await cleanup(r)
          await port.acknowledgeReference({ referenceId: r.referenceId, writeId: r.writeId })
        } catch { /* The durable schedule retries unknown writes or deletes. */ }
      }))
    },
  }
}

module.exports = { createReferences, isDigest, requestDigest }
