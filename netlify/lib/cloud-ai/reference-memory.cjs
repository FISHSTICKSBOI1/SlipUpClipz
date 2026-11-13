'use strict'
// Test-only transactional mirror of the private upload registry.
const { fail, permission, verifiedConsent } = require('./domain.cjs')

function referenceMemory(tx) {
  const get = (s, id) => (s.uploads ??= new Map()).get(id)
  const consent = (s, r, at) => {
    const c = s.consents.get(r.consentId)
    return verifiedConsent(c, r.owner, r.sha256, at) && c.requestDigest === r.requestDigest
  }
  return {
    issueReference: input => tx(s => {
      const { at, ...r } = input
      if (!consent(s, r, at)) fail('verified_permission_required', 403)
      s.uploads ??= new Map()
      const prior = [...s.uploads.values()].find(upload => upload.consentId === r.consentId)
      if (prior) {
        if (!['issued', 'writing', 'ready'].includes(prior.state) || prior.expiresAt <= at) fail('reference_not_available', 409)
        return prior
      }
      r.expiresAt = Math.min(r.expiresAt, s.consents.get(r.consentId).expiresAt)
      r.state = 'issued'
      s.uploads.set(r.referenceId, r)
      return r
    }),
    startReference: ({ owner, referenceId, sha256, at }) => tx(s => {
      const r = get(s, referenceId)
      if (!r || r.owner !== owner || r.sha256 !== sha256 || r.expiresAt <= at) fail('invalid_reference')
      if (!consent(s, r, at)) fail('verified_permission_required', 403)
      if (!['issued', 'writing', 'ready'].includes(r.state)) fail('reference_not_available', 409)
      if (r.state === 'issued') r.state = 'writing'
      return r
    }),
    finishReference: ({ owner, referenceId, writeId, bytes, durationMs, at }) => tx(s => {
      const r = get(s, referenceId)
      if (r?.writeId !== writeId || r.owner !== owner || !['writing', 'ready'].includes(r.state) || r.expiresAt <= at ||
        !consent(s, r, at)) fail('reference_not_available', 409)
      if (r.state === 'ready' && (r.bytes !== bytes || r.durationMs !== durationMs)) fail('reference_not_available', 409)
      Object.assign(r, { state: 'ready', bytes, durationMs, immutable: true, version: writeId })
    }),
    retireReference: ({ owner, referenceId, at }) => tx(s => {
      const r = get(s, referenceId)
      if (r?.owner === owner && ['issued', 'writing', 'ready'].includes(r.state)) {
        Object.assign(r, { state: 'retired', cleanupAt: at })
      }
    }),
    dueReferences: ({ at }) => tx(s => {
      const due = [...(s.uploads?.values() ?? [])].filter(r => r.state === 'retired'
        ? r.cleanupAt <= at : ['issued', 'writing', 'ready'].includes(r.state) && (r.expiresAt <= at || !consent(s, r, at)))
      return due.sort((a, b) => (a.cleanupAt ?? a.expiresAt) - (b.cleanupAt ?? b.expiresAt)).slice(0, 20).map(r => {
        Object.assign(r, { state: 'retired', cleanupAt: at + 60_000 })
        return r
      })
    }),
    acknowledgeReference: ({ referenceId, writeId }) => tx(s => {
      const r = get(s, referenceId)
      if (r?.writeId === writeId && r.state === 'retired') r.state = 'deleted'
    }),
    inspectStagedReference: ({ owner, referenceId, at }) => tx(s => {
      const r = get(s, referenceId)
      return r?.owner === owner && ['ready', 'claimed'].includes(r.state) && r.expiresAt > at ? r : null
    }),
    referenceForExecution: ({ owner, jobId, referenceId, sha256, executionId, at }) => tx(s => {
      const r = get(s, referenceId), j = s.jobs.get(jobId)
      if (r?.owner === owner && r.sha256 === sha256 && r.state === 'claimed' &&
        j?.owner === owner && j.referenceId === referenceId && j.status === 'running' &&
        j.providerState === 'occupied' && j.dispatchStarted && j.executionId === executionId &&
        j.runUntil > at && r.expiresAt > at && permission(s, j, at)) return r
      return null
    }),
  }
}
module.exports = { referenceMemory }
