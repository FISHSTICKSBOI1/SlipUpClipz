'use strict'

const { createHash } = require('node:crypto')
const { CloudError, fail } = require('./domain.cjs')
const { requestDigest } = require('./references.cjs')
const { fixture } = require('./provider/step5-job.cjs')

const keyPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const maxAudio = 1_048_576
const maxBody = Math.ceil(maxAudio / 3) * 4 + 4096

function createStep6Pending({ deadline, now = Date.now, monotonic = () => performance.now() }) {
  let cutoff = deadline
  let monotonicCutoff = monotonic() + deadline - now()
  let sessionDeadline = cutoff, sessionMonotonic = monotonicCutoff
  let entry, timer, closed = false
  let cancelled = false
  let service, token, consentId, admission
  let phase = 'allocating'
  const remaining = () => Math.min(cutoff - now(), monotonicCutoff - monotonic())
  const clearAudio = () => {
    entry?.audio?.fill(0)
    if (entry) entry.audio = undefined
  }
  function stop(status = 'failed', error = 'pending_expired') {
    closed = true
    clearTimeout(timer)
    if (entry && !entry.job && entry.status === 'queued') {
      entry.status = status
      entry.error = error
      entry.abort.abort()
    }
    clearAudio()
  }
  function arm() {
    clearTimeout(timer)
    timer = setTimeout(() => remaining() > 0 ? arm() : stop(), Math.max(1, Math.ceil(remaining())))
    timer.unref()
  }
  arm()
  function view(job) {
    return { ...job, id: entry.key, status: job?.status ?? entry.status,
      ...(!job && { reservedCredits: 0, chargedCredits: 0, error: entry.error }) }
  }
  function check(key) {
    if (!entry || entry.key !== key) fail('job_not_found', 404)
    if (remaining() <= 0 && !entry.job) stop()
  }
  return Object.freeze({
    observe({ phase: next, attestationCutoff, runDeadline, windowAt, monotonicAt, admissionDeadline }) {
      if (closed) return
      if (next) phase = next
      if (admissionDeadline !== undefined) {
        cutoff = admissionDeadline
        monotonicCutoff = monotonic() + cutoff - now()
        sessionDeadline = cutoff
        sessionMonotonic = monotonicCutoff
      }
      const assignmentDeadline = attestationCutoff ?? runDeadline
      if (assignmentDeadline !== undefined) {
        cutoff = Math.min(cutoff, assignmentDeadline)
        monotonicCutoff = Math.min(monotonicCutoff, monotonicAt + cutoff - windowAt)
      }
      if (remaining() <= 0) stop()
      else arm()
      if (next === 'stopping') stop('failed', 'generation_stopped')
    },
    phase: () => phase,
    remaining,
    active: () => !closed && remaining() > 0,
    sessionRemaining: () => Math.min(sessionDeadline - now(), sessionMonotonic - monotonic()),
    confirmed: () => !closed && remaining() > 0 && Boolean(entry?.audio),
    canAssign: () => !closed && remaining() > 0,
    shouldStop: () => cancelled || (closed && !entry?.job),
    attach(cloudService, internalToken, consent) {
      if (service) throw Error('step6_service_attached')
      service = cloudService
      token = internalToken
      consentId = consent
    },
    stop,
    async settle() {
      try { await admission }
      catch (error) {
        if (!service || !entry) throw error
        const job = await service.findStep6Job(token, entry.key)
        if (!job) throw error
        entry.job = entry.status === 'cancelled' ? await service.cancelJob(token, job.id)
          : await service.failStep6Job(job.id)
      }
    },
    balance() { return service ? service.balance(token) : { available: 1, reserved: 0 } },
    submit(key, input) {
      const { audioWav, text, refText } = input ?? {}
      if (!keyPattern.test(key) || typeof audioWav !== 'string' || audioWav.length > maxBody ||
          typeof text !== 'string' || typeof refText !== 'string' ||
          requestDigest({ text, refText }) !== fixture.promptDigest) fail('synthetic_fixture_denied', 403)
      const audio = Buffer.from(audioWav, 'base64')
      try {
        if (audio.length > maxAudio || audio.toString('base64') !== audioWav ||
            createHash('sha256').update(audio).digest('hex') !== fixture.referenceSha256) {
          fail('synthetic_fixture_denied', 403)
        }
        if (entry?.key === key) return view(entry.job)
        if (closed || remaining() <= 0 || entry) fail('pending_unavailable', 409)
        entry = { key, text, refText, audio: Buffer.from(audio), status: 'queued', abort: new AbortController() }
        return view()
      } finally { audio.fill(0) }
    },
    async status(key) {
      check(key)
      return view(entry.job && await service.getJob(token, entry.job.id))
    },
    async cancel(key) {
      check(key)
      cancelled = true
      stop('cancelled', 'cancelled')
      await admission?.catch(() => {})
      if (entry.job) entry.job = await service.cancelJob(token, entry.job.id)
      return view(entry.job)
    },
    async audio(key) {
      check(key)
      if (!entry.job) fail('output_unavailable', 410)
      return service.readOutput(token, entry.job.id)
    },
    async admit(signal) {
      if (closed || remaining() <= 0 || !entry?.audio || admission || !service) return null
      const operation = AbortSignal.any([signal, entry.abort.signal])
      admission = (async () => {
        let grant, input
        const assertCurrent = () => {
          operation.throwIfAborted()
          if (closed || remaining() <= 0) fail('generation_stopped', 409)
        }
        try {
          assertCurrent()
          grant = await service.authorizeReference(token, { consentId, sha256: fixture.referenceSha256,
            requestDigest: fixture.promptDigest })
          assertCurrent()
          await service.stageReference(token, grant.referenceId, entry.audio, { signal: operation })
          clearAudio()
          assertCurrent()
          input = { idempotencyKey: entry.key, referenceId: grant.referenceId, consentId,
            text: entry.text, refText: entry.refText }
          try { entry.job = await service.createJob(token, input) }
          catch (error) {
            entry.job = await service.findStep6Job(token, entry.key)
            if (!entry.job) throw error
          }
          assertCurrent()
          return entry.job
        } catch (error) {
          if (entry.job) {
            entry.job = entry.status === 'cancelled' ? await service.cancelJob(token, entry.job.id)
              : await service.failStep6Job(entry.job.id)
          } else if (grant) {
            await service.releaseUnclaimed(token, grant.referenceId)
            await service.sweep()
          }
          if (!closed) stop('failed', error instanceof CloudError ? error.code : 'admission_failed')
          return null
        } finally { clearAudio() }
      })()
      return admission
    },
  })
}

module.exports = { createStep6Pending, keyPattern, maxBody }
