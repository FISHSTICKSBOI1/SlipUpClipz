'use strict'

const { randomUUID } = require('node:crypto')
const { fail } = require('./domain.cjs')
const { bounded } = require('./provider/protocol.cjs')
const { isIsolatedSaladProvider } = require('./provider/salad-shared.cjs')
const { isIsolatedHostedProvider } = require('./provider/hosted-pilot.cjs')

const minute = 60_000
const day = 86_400_000
const priorities = new Set(['high', 'medium', 'low', 'batch'])
const providerPhases = new Set(['starting', 'allocating', 'downloading', 'initializing', 'ready', 'interrupted'])
const finite = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max

function createSharedGpu({ repository, provider, config }) {
  if (typeof repository?.sharedGpuTransaction !== 'function' ||
      (provider?.kind !== 'in-process-simulation' && !isIsolatedSaladProvider(provider) && !isIsolatedHostedProvider(provider)) ||
      !['start', 'observe', 'stop'].every(method => typeof provider[method] === 'function')) {
    throw Error('shared_gpu_simulation_required')
  }
  const { gpuClass, priority = 'high', hourlyMicros, dailyBudgetMicros,
    idleMinutes = 20, startupMinutes = 15, maximumMinutes = 90 } = config ?? {}
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(gpuClass ?? '') || !priorities.has(priority) ||
      !finite(hourlyMicros, 1, 10_000_000) || !finite(dailyBudgetMicros, 1, 100_000_000) ||
      !finite(idleMinutes, 15, 30) || !finite(startupMinutes, 1, 20) ||
      !finite(maximumMinutes, startupMinutes + idleMinutes, 180)) throw Error('invalid_shared_gpu_policy')

  // All times are from the repository's transaction clock. Reserve the worst
  // case before Start, including both UTC days when the lease spans midnight.
  function costs(start, end, rate) {
    const result = {}
    for (let bucket = Math.floor(start / day); bucket * day < end; bucket++) {
      const ms = Math.min(end, (bucket + 1) * day) - Math.max(start, bucket * day)
      if (ms > 0) result[bucket] = Math.ceil(ms * rate / 3_600_000)
    }
    return result
  }
  const view = state => ({
    phase: state.lease?.phase ?? (state.disabled ? 'disabled' : 'stopped'),
    ...(state.lease?.phase === 'downloading' && state.lease.progress !== undefined ?
      { downloadPercent: state.lease.progress } : {}),
  })
  const transact = fn => repository.sharedGpuTransaction(fn)
  const providerCall = (method, lease) => bounded(signal => Promise.resolve(provider[method]({
    leaseId: lease.id, gpuClass: lease.gpuClass, priority: lease.priority, signal,
    deadline: lease.deadline, hourlyMicros: lease.hourlyMicros, wasReady: lease.hasBeenReady === true,
  })), 5000)

  async function request() {
    const result = await transact((state, { at }) => {
      if (state.disabled) fail('cloud_capacity_disabled', 503)
      if (state.lease) return { status: view(state) }
      const deadline = at + maximumMinutes * minute
      const reserve = costs(at, deadline, hourlyMicros)
      if (Object.entries(reserve).some(([date, amount]) => (state.spent[date] ?? 0) + amount > dailyBudgetMicros)) {
        fail('cloud_infrastructure_budget', 503)
      }
      const lease = { id: randomUUID(), gpuClass, priority, hourlyMicros, startAt: at,
        startupDeadline: at + startupMinutes * minute, deadline, phase: 'starting', stopAfter: at }
      state.lease = lease
      return { start: lease, status: view(state) }
    })
    if (result.start) {
      // A lost Start reply is reconciled by observing this lease. Replaying the
      // customer request must never submit a second Start.
      try { await providerCall('start', result.start) } catch { /* ambiguous */ }
    }
    return result.status
  }

  async function tick() {
    const lease = await transact(state => state.lease)
    if (!lease) return
    let observation
    try { observation = await providerCall('observe', lease) } catch { /* no evidence */ }
    const action = await transact((state, { at, queued, occupied }) => {
      const current = state.lease
      if (current?.id !== lease.id) return null
      // Concurrent reconcilers must not let an older reply regress readiness
      // or finalize a newer operation. The provider sequences observations per lease.
      const fresh = observation?.leaseId === current.id && finite(observation.sequence, 1, Number.MAX_SAFE_INTEGER) &&
        observation.sequence > (current.observationSequence ?? 0)
      if (fresh) {
        current.observationSequence = observation.sequence
        if (observation.phase === 'stopped' && observation.fenced === true) {
          const settled = costs(current.startAt, at, current.hourlyMicros)
          const today = Math.floor(at / day)
          for (const date of Object.keys(state.spent)) if (Number(date) < today) delete state.spent[date]
          if (settled[today]) state.spent[today] = (state.spent[today] ?? 0) + settled[today]
          state.lease = null
          return null
        }
        if (current.phase !== 'stopping' && providerPhases.has(observation.phase)) {
          current.phase = observation.phase
          current.progress = observation.phase === 'downloading' && finite(observation.downloadPercent, 0, 100)
            ? observation.downloadPercent : undefined
          current.hasBeenReady ||= observation.phase === 'ready'
          current.lastObservationAt = at
        }
      }
      if (queued || occupied || current.phase !== 'ready') delete current.idleSince
      else current.idleSince ??= at
      const idle = current.idleSince !== undefined && at - current.idleSince >= idleMinutes * minute
      const forced = state.disabled || at >= current.deadline || current.phase === 'interrupted' ||
        (!current.hasBeenReady && at >= current.startupDeadline) ||
        (current.hasBeenReady && at - current.lastObservationAt >= minute)
      if (forced || idle) current.phase = 'stopping'
      if (current.phase !== 'stopping' || at < current.stopAfter) return null
      current.stopAfter = at + 10_000
      return current
    })
    if (action) {
      // Stop is exact-lease and idempotent. An accepted reply is not shutdown
      // proof and cannot release the reservation.
      try { await providerCall('stop', action) } catch { /* retry by reconciliation */ }
    }
  }

  return Object.freeze({
    request, tick,
    status: () => transact(view),
    async acquireDispatch() {
      return transact((state, { at, queued, occupied }) => {
        const lease = state.lease
        if (state.disabled || lease?.phase !== 'ready' || at >= lease.deadline ||
          at - lease.lastObservationAt >= minute || !queued || occupied || state.dispatch?.until > at) return null
        delete lease.idleSince
        state.dispatch = { id: randomUUID(), leaseId: lease.id, until: at + 5 * minute }
        return state.dispatch
      })
    },
    permitsDispatch: dispatch => transact((state, { at }) => {
      const lease = state.lease
      return !state.disabled && state.dispatch?.id === dispatch.id && state.dispatch.until > at &&
        lease?.id === dispatch.leaseId && lease.phase === 'ready' && at < lease.deadline &&
        at - lease.lastObservationAt < minute
    }),
    releaseDispatch: dispatch => transact(state => {
      if (state.dispatch?.id === dispatch.id) delete state.dispatch
    }),
    async emergencyStop() {
      await transact(state => { state.disabled = true })
      await tick()
    },
  })
}

module.exports = { createSharedGpu }
