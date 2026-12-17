'use strict'

const { randomUUID } = require('node:crypto')
const { CloudError, fail, identifier } = require('./domain.cjs')
const { inspectWav } = require('./wav.cjs')
const { createReferenceStorage, digest } = require('./reference-storage.cjs')

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const requestDigest = ({ text, refText }) => digest(JSON.stringify([text, refText]))
const grantView = r => ({ referenceId: r.referenceId, consentId: r.consentId, sha256: r.sha256, expiresAt: r.expiresAt })

function createReferences({ port, storage, principal, bounded, now, policy, syntheticPilot }) {
  const objects = createReferenceStorage(storage, bounded, policy.storageTimeoutMs)
  for (const operation of ['issueReference', 'startReference', 'finishReference', 'retireReference',
    'dueReferences', 'acknowledgeReference', 'referenceForExecution', 'inspectStagedReference']) {
    if (typeof port[operation] !== 'function') throw Error('Reference repository is incomplete')
  }
  return {
    async authorizeReference(token, input) {
      const owner = await principal(token)
      const consentId = identifier(input?.consentId)
      if (!isDigest(input?.sha256) || !isDigest(input?.requestDigest)) fail('invalid_request')
      syntheticPilot?.assertFixture(owner, input.sha256, input.requestDigest)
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
      syntheticPilot?.assertReference(owner, sha256)
      if (signal?.aborted) fail('generation_stopped')
      const r = await port.startReference({ owner, referenceId, sha256, at: now() })
      if (r.state === 'ready') return
      try {
        await objects.put(r, audio, { sha256, remainingMs: r.expiresAt - now(), signal })
        if (signal?.aborted) fail('generation_stopped')
        await port.finishReference({ owner, referenceId, writeId: r.writeId, ...info, at: now() })
      } catch (error) {
        // An uncertain PUT or finalize can be retried using the same identity.
        // Explicit release and expiration still own cleanup of every attempt.
        if (port.checkConsentRevocation && !signal?.aborted) await port.checkConsentRevocation({owner,consentId:r.consentId})
        if (error instanceof CloudError) throw error
        fail('storage_unavailable', 503)
      }
    },
    async releaseUnclaimed(token, referenceId) {
      const owner = await principal(token)
      await port.retireReference({ owner, referenceId: identifier(referenceId), at: now() })
    },
    async readReferenceForExecution(input) {
      const request = { ...input, sha256: input.sha256 ?? input.referenceSha256 }
      syntheticPilot?.assertFixture(request.owner, request.sha256, requestDigest(request))
      const r = await port.referenceForExecution({ ...request, at: now() })
      if (!r) fail('verified_permission_required', 403)
      const bytes = await objects.read(r, { signal: input.signal })
      inspectWav(bytes, { reference: true })
      if (digest(bytes) !== r.sha256 || input.signal?.aborted ||
        !await port.referenceForExecution({ ...request, at: now() })) fail('verified_permission_required', 403)
      return bytes
    },
    cleanup: objects.erase,
    async sweep() {
      const due = await port.dueReferences({ at: now() })
      await Promise.all(due.map(async r => {
        try {
          await objects.erase(r)
          await port.acknowledgeReference({ referenceId: r.referenceId, writeId: r.writeId })
        } catch { /* The durable schedule retries unknown writes or deletes. */ }
      }))
    },
  }
}

module.exports = { createReferences, isDigest, requestDigest }
