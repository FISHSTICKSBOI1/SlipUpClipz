'use strict'
const { step6Kind, step6Protocol, isVerifiedStep6 } = require('./provider/capabilities.cjs')
const ACTIVE = new Set(['queued', 'running'])
class CloudError extends Error {
  constructor(code, status = 400, retryAfter) {
    super(code)
    this.code = code
    this.status = status
    if (retryAfter !== undefined) this.retryAfter = retryAfter
  }
}
function fail(code, status) { throw new CloudError(code, status) }
function identifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) fail('invalid_request')
  return value
}
function view(job) {
  return { id: job.id, status: job.status, reservedCredits: ACTIVE.has(job.status) ? job.cost : 0,
    chargedCredits: job.status === 'succeeded' ? job.cost : 0, error: job.error,
    createdAt: job.createdAt, updatedAt: job.updatedAt ?? job.finishedAt ?? job.createdAt, outputExpiresAt: job.outputExpiresAt }
}
function verifiedConsent(c, owner, sha256, at) {
  return c && c.owner === owner && c.referenceSha256 === sha256 && c.status === 'verified' &&
    c.scope === 'voice-cloning' && typeof c.evidenceId === 'string' && c.evidenceId.length > 0 && Number.isFinite(c.expiresAt) && c.expiresAt > at
}
function permission(state, job, at) {
  return verifiedConsent(state.consents.get(job.consentId), job.owner, job.referenceSha256, at)
}
function providerEvidence(ack) {
  const e=ack?.evidence
  const step6=e?.kind===step6Kind && e.protocol===step6Protocol && isVerifiedStep6(ack)
  if(!e||!((e.kind==='simulation'&&e.protocol==='slipup-gpu-simulation-v1')||
    (['supervised-pilot','synthetic-pilot'].includes(e.kind)&&e.protocol==='slipup-cloud-pilot-v1')||step6)||
    typeof e.receiptId!=='string'||!/^[a-f0-9-]{36}$/.test(e.receiptId)||
    !/^[a-f0-9]{64}$/.test(e.sha256)||!/^[a-f0-9]{64}$/.test(e.profileDigest)||
    (e.resultSha256!==undefined&&(typeof e.resultSha256!=='string'||!/^[a-f0-9]{64}$/.test(e.resultSha256))))return null
  return {kind:e.kind,protocol:e.protocol,receiptId:e.receiptId,sha256:e.sha256,profileDigest:e.profileDigest,
    ...(e.resultSha256!==undefined&&{resultSha256:e.resultSha256})}
}
function terminalAck(ack) { return ack?.terminal === true && ack.fenced === true && ack.durable === true &&
  (ack.evidence===undefined||providerEvidence(ack)!==null) }
module.exports = { ACTIVE, CloudError, fail, identifier, view, permission, verifiedConsent, terminalAck, providerEvidence }
