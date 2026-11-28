'use strict'

const { setTimeout: sleep } = require('node:timers/promises')
const { createStep6Slot, fixture } = require('./step5-job.cjs')
const { digest, PROFILE_DIGEST } = require('./profile.cjs')
const { requestDigest } = require('../references.cjs')
const { fail } = require('../domain.cjs')
const { isSyntheticPilotPolicy } = require('../synthetic-pilot-policy.cjs')

const providers = new WeakMap()
const verified = new WeakMap()
const kind = 'synthetic-step6'
const protocol = 'slipup-cloud-step6-v1'

function createStep6Job({ syntheticPolicy, deadline, now = Date.now, monotonic = () => performance.now(), ...options }) {
  if (!isSyntheticPilotPolicy(syntheticPolicy) || syntheticPolicy.accounts.length !== 1 ||
      syntheticPolicy.accounts[0] !== fixture.owner || !Number.isSafeInteger(deadline) || deadline <= now()) {
    throw Error('step6_configuration')
  }
  let service, jobId, run, request, receive, reject, uploadSignal, completion
  let admission = Promise.resolve()
  let phase = 'allocating'
  let until = deadline
  let monotonicUntil = monotonic() + deadline - now()
  let stopped = false, deadlineTimer, stopping
  const remaining = () => Math.min(until - now(), monotonicUntil - monotonic())
  const isOpen = () => !stopped && remaining() > 0 && !request?.signal.aborted && !uploadSignal?.aborted

  function observe({ phase: next, runDeadline, windowAt, monotonicAt }) {
    if (stopped) return
    if (runDeadline !== undefined) {
      if (!Number.isSafeInteger(runDeadline) || runDeadline > deadline) throw Error('step6_deadline')
      until = Math.min(until, runDeadline)
      monotonicUntil = Math.min(monotonicUntil, monotonicAt + runDeadline - windowAt)
      armDeadline()
    }
    if (next === 'stopping') void stopRun().catch(() => {})
    else if (next) phase = next
  }

  function armDeadline() {
    clearTimeout(deadlineTimer)
    deadlineTimer = setTimeout(() => {
      if (remaining() > 0) armDeadline()
      else void stopRun().catch(() => {})
    }, Math.max(1, Math.ceil(remaining())))
    deadlineTimer.unref()
  }

  async function stopRun() {
    if (!stopping) {
      stopped = true
      phase = 'stopping'
      clearTimeout(deadlineTimer)
      reject?.(Error('generation_stopped'))
      stopping = (async () => {
        if (jobId) await service.failStep6Job(jobId)
        await run
      })()
    }
    return stopping
  }

  function assertOpen() {
    if (!isOpen()) fail('generation_stopped', 409)
  }

  const provider = Object.freeze({
    async generate(input) {
      assertOpen()
      if (input.jobId !== jobId || request || input.signal.aborted ||
          input.referenceSha256 !== fixture.referenceSha256 || requestDigest(input) !== fixture.promptDigest) {
        fail('synthetic_fixture_denied', 403)
      }
      // Recheck the consent and the staged bytes through the service's execution fence.
      await service.readReferenceForExecution(input)
      assertOpen()
      input.signal.throwIfAborted()
      return new Promise((resolve, rejectResult) => {
        receive = resolve
        reject = rejectResult
        request = input
      })
    },
  })
  const control = Object.freeze({
    syntheticPolicy, assertOpen, canCapture: isOpen, deadline: () => until,
    status: () => ({ phase }),
    admit(replay, reserve) {
      const next = admission.then(async () => {
        const prior = await replay()
        if (prior) return prior
        assertOpen()
        if (jobId) fail('pilot_job_limit', 409)
        const job = await reserve()
        jobId = job.id
        if (!isOpen()) return service.failStep6Job(jobId)
        return job
      })
      admission = next.catch(() => {})
      return next
    },
    accepts(id, ack) { return id === jobId && ack === completion && verified.get(ack) === provider && isOpen() },
    fenced(id, executionId) {
      // The only v5 assignment was consumed (or never published). No route can
      // publish it again, even if the worker or the HTTP request is still alive.
      if (id !== jobId || !run || (request && request.executionId !== executionId)) return null
      stopped = true
      phase = 'stopping'
      return { executionId, terminal: true, fenced: true, durable: true, disposition: 'absent_fenced' }
    },
  })
  providers.set(provider, control)

  const slot = createStep6Slot({ ...options, syntheticPolicy, now, monotonic }, {
    isOpen,
    async claim(signal) {
      // v5 asks once. Leave the job queued until this authenticated poll.
      const pollSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)])
      try {
        while (!jobId && isOpen()) await sleep(25, undefined, { signal: pollSignal })
        if (!jobId || run || !isOpen()) return null
        let finished = false
        run = service.runJob(jobId).finally(() => { finished = true })
        run.catch(() => {})
        while (!request && !finished && isOpen()) await sleep(10, undefined, { signal: pollSignal })
        if (!request) {
          await stopRun()
          return null
        }
        if (!isOpen()) return null
        return request
      } catch (error) {
        if (run || signal.aborted) throw error
        return null
      }
    },
    async commit(wav, receipt, signal) {
      uploadSignal = signal
      assertOpen()
      completion = Object.freeze({ executionId: receipt.executionId, terminal: true, fenced: true,
        durable: true, disposition: 'terminal', evidence: Object.freeze({
          kind, protocol, receiptId: receipt.receiptId, profileDigest: PROFILE_DIGEST,
          sha256: digest(JSON.stringify(receipt)), resultSha256: receipt.sha256,
        }) })
      verified.set(completion, provider)
      receive({ wav, completion })
      await run
      if ((await service.step6JobStatus(jobId)) !== 'succeeded') throw Error('step6_settlement')
    },
    fail(error) {
      reject?.(error)
      void stopRun().catch(() => {})
    },
  })
  armDeadline()
  return Object.freeze({ provider, directory: slot.directory, observe, stop: stopRun,
    attach(cloudService) { service = cloudService },
    pilot: Object.freeze({ ...slot, abortOnDisconnect: true }) })
}

module.exports = { createStep6Job, step6For: provider => providers.get(provider),
  step6Kind: kind, step6Protocol: protocol, isVerifiedStep6: ack => verified.has(ack) }
