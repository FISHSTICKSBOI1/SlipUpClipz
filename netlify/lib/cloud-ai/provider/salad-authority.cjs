'use strict'

const { isDeepStrictEqual } = require('node:util')
const { createRetirementVerifier } = require('./salad-retirement.cjs')
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function createSaladPilotAuthority({ repository, armIsCurrent, resolveWorker, readRetirement, watchdogPublicKey }) {
  if (typeof repository?.sharedGpuTransaction !== 'function' ||
      ![armIsCurrent, resolveWorker, readRetirement].every(port => typeof port === 'function')) {
    throw Error('invalid_salad_authority')
  }
  const verify = createRetirementVerifier({ publicKey: watchdogPublicKey })
  const transact = fn => repository.sharedGpuTransaction(fn)
  async function supervisionIsCurrent(binding, signal) {
    try { return !signal?.aborted && await armIsCurrent(binding, signal) === true && !signal?.aborted }
    catch { return false }
  }
  return Object.freeze({
    supervisionIsCurrent,
    async claimOneShotStart(binding, signal) {
      if (!await supervisionIsCurrent(binding, signal)) return false
      return transact((state, { at }) => {
        if (signal?.aborted || state.disabled || state.lease?.id !== binding.leaseId ||
            state.lease.deadline !== binding.deadline || at >= binding.deadline) return false
        const entry = state.saladPilot ??= { binding, sequence: 0 }
        if (entry.consumed || !isDeepStrictEqual(entry.binding, binding)) return false
        entry.consumed = true
        return true
      })
    },
    nextObservation(binding, signal) {
      return transact(state => {
        if (signal?.aborted || state.lease?.id !== binding.leaseId) throw Error('salad_lease_unverified')
        const entry = state.saladPilot ??= { binding, sequence: 0 }
        if (!isDeepStrictEqual(entry.binding, binding)) throw Error('salad_lease_unverified')
        return ++entry.sequence
      })
    },
    async registeredWorker(binding, instanceId, signal) {
      const worker = await resolveWorker(instanceId, signal)
      return transact(state => {
        const entry = state.saladPilot
        if (signal?.aborted || state.disabled || state.lease?.id !== binding.leaseId ||
            !isDeepStrictEqual(entry?.binding, binding) || !entry.consumed || entry.retired) return 'unknown'
        if (entry.instanceId && (entry.instanceId !== instanceId || entry.worker?.id !== worker?.id ||
            entry.worker?.hostGeneration !== worker?.hostGeneration)) return 'replaced'
        if (!id.test(worker?.id ?? '') || !id.test(worker?.hostGeneration ?? '')) return 'unknown'
        entry.instanceId = instanceId
        entry.worker = { id: worker.id, hostGeneration: worker.hostGeneration }
        return 'verified'
      })
    },
    async activeWorker({ leaseId, expectedTarget, signal }) {
      const read = () => transact((state, { at }) => !state.disabled && state.lease?.id === leaseId &&
        state.lease.phase === 'ready' && at < state.lease.deadline &&
        at - state.lease.lastObservationAt < 60_000 && !state.saladPilot?.retired ? state.saladPilot : null)
      const entry = await read()
      if (expectedTarget && !(entry?.binding && entry.binding.groupId === expectedTarget.groupId &&
          entry.binding.group === expectedTarget.group && entry.binding.image === expectedTarget.image)) return null
      if (!entry?.worker || !await supervisionIsCurrent(entry.binding, signal)) return null
      const worker = await resolveWorker(entry.instanceId, signal)
      const current = await read()
      return !signal?.aborted && worker?.id === entry.worker.id &&
        worker?.hostGeneration === entry.worker.hostGeneration &&
        isDeepStrictEqual(current?.worker, entry.worker) && isDeepStrictEqual(current?.binding, entry.binding) ? entry.worker : null
    },
    async sealedStop(binding, signal) {
      const evidence = await readRetirement(binding, signal)
      return transact(state => {
        const entry = state.saladPilot
        if (signal?.aborted || !entry || !isDeepStrictEqual(entry.binding, binding) ||
            state.lease?.id !== binding.leaseId) return false
        if (entry.retired) return true
        const worker = entry.worker?.hostGeneration ?? null
        if (!verify(binding, worker, evidence)) return false
        entry.retired = { observedAt: evidence.observedAt, workerGeneration: worker }
        state.disabled = true
        return true
      })
    },
  })
}

module.exports = { createSaladPilotAuthority }
