'use strict'

const { bounded, error } = require('./protocol.cjs')
const { digest, PROFILE, PROFILE_DIGEST } = require('./profile.cjs')
const { inspectWav } = require('../wav.cjs')
const { terminal } = require('./controller.cjs')

// The runtime is a trusted launcher, separate from the inference process.
// Its fence must prevent every future launch for this execution and epoch,
// including delayed launches, and confirm the entire process tree has exited.
function createWorkerSupervisor({ channel, workerId, readReference, runtime,
  now = Date.now, operationMs = 5000 } = {}) {
  if (typeof channel !== 'function' || typeof readReference !== 'function' ||
      typeof runtime?.run !== 'function' || typeof runtime?.stopAndFence !== 'function' ||
      typeof workerId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(workerId) ||
      !Number.isSafeInteger(operationMs) || operationMs < 1 || operationMs > 30000) {
    throw error('controller_configuration')
  }

  async function exchange(operation, identity, payload = {}) {
    return bounded(() => channel(operation, identity, { ...payload, workerId }), operationMs)
  }

  function matches(record, identity) {
    return record?.jobId === identity.jobId && record.executionId === identity.executionId &&
      record.owner === workerId && record.profileDigest === PROFILE_DIGEST
  }

  function finished(record, identity, epoch) {
    return matches(record, identity) && record.epoch === epoch && terminal(record.state) &&
      record.terminal === true && record.fenced === true && record.durable === true &&
      typeof record.receiptId === 'string' && record.receiptId.length > 0
  }

  async function finish(identity, epoch, state, wav) {
    const resultHash = wav && digest(wav)
    const evidence = await bounded(signal => runtime.stopAndFence({ ...identity, workerId, epoch, signal }), operationMs)
    if (evidence?.jobId !== identity.jobId || evidence.executionId !== identity.executionId ||
        evidence.workerId !== workerId || evidence.epoch !== epoch ||
        evidence.exited !== true || evidence.fenced !== true) throw error('controller_termination_unverified')
    let receipt
    try {
      // This controller and receipt format currently belong to simulation.
      receipt = await exchange('finish', identity, { epoch, state, resultHash, simulatedStopped: true })
    } catch {
      // A commit can survive its response. A status read cannot authorize a launch.
      receipt = await exchange('status', identity)
    }
    if (!finished(receipt, identity, epoch) ||
        (receipt.state !== state && receipt.state !== 'cancelled') ||
        (receipt.state === 'succeeded' && receipt.resultHash !== resultHash)) {
      throw error('controller_invalid_receipt')
    }
    return { receipt, wav: receipt.state === 'succeeded' ? wav : null }
  }

  return Object.freeze({
    async run(input) {
      const assignment = { ...input, model: { ...input.model } }
      const { jobId, executionId, deadline, signal } = assignment
      const identity = { jobId, executionId }
      if (!Number.isSafeInteger(deadline) || deadline <= now() || signal?.aborted) throw error('generation_stopped')
      if (assignment.model?.id !== PROFILE.model || assignment.model.temperature !== PROFILE.temperature ||
          assignment.model.subtalker_temperature !== PROFILE.subtalker_temperature ||
          assignment.language !== PROFILE.language) throw error('controller_invalid_profile')
      const fingerprint = digest(JSON.stringify([assignment.owner, assignment.referenceSha256,
        assignment.text, assignment.refText]))
      const lease = await exchange('claim', identity, { fingerprint })
      if (!matches(lease, identity) || lease.state !== 'authorized' || typeof lease.epoch !== 'string') {
        throw error('controller_not_claimed')
      }
      if (lease.fingerprint !== fingerprint) throw error('controller_invalid_submission')
      const { epoch } = lease
      const started = await exchange('start', identity, { epoch })
      if (!matches(started, identity) || started.state !== 'running' || started.epoch !== epoch) {
        throw error('controller_stale_authorization')
      }
      let wav = null
      try {
        const value = await bounded(async abort => {
          const reference = Buffer.from(await readReference({ ...assignment, workerId, epoch, signal: abort }))
          inspectWav(reference, { reference: true })
          if (digest(reference) !== assignment.referenceSha256) throw error('invalid_reference')
          if (abort.aborted || deadline <= now()) throw error('generation_stopped')
          return runtime.run({ ...assignment, reference, workerId, epoch, fingerprint, signal: abort })
        }, deadline - now(), signal)
        inspectWav(value)
        if (!signal?.aborted && deadline > now()) wav = Buffer.from(value)
      } catch {
        // Abort and runtime errors cannot prove exit. The fence below decides.
      }
      return finish(identity, epoch, wav ? 'succeeded' : 'failed', wav)
    },
    async recover({ jobId, executionId }) {
      const identity = { jobId, executionId }
      const status = await exchange('status', identity)
      if (!matches(status, identity)) throw error('controller_recovery_unavailable')
      if (finished(status, identity, status.epoch)) return { receipt: status, wav: null }
      if (status.state !== 'running') throw error('controller_recovery_unavailable')
      // Recovery may close a stopped execution. It never launches or reuses
      // unverified output from a crashed supervisor.
      return finish(identity, status.epoch, 'failed', null)
    },
  })
}

module.exports = { createWorkerSupervisor }
