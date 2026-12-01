'use strict'
const { createHash } = require('node:crypto')

function attachSharedGpuState(repository, now) {
  repository.sharedGpuTransaction = mutate => repository.transaction(data => {
    data.sharedGpu ??= { spent: {}, lease: null, disabled: false }
    const jobs = Array.from(data.jobs.values())
    return mutate(data.sharedGpu, {
      at: now(), queued: jobs.some(job => ['queued', 'running'].includes(job.status)),
      occupied: jobs.some(job => job.providerState === 'occupied' && job.dispatchStarted),
    })
  })
}

function createSharedGpuSimulation({ now, launch, generate }) {
  const stopped = new Set(), active = new Set(), phase = new Map()
  const starts = [], stops = [], batches = []
  let sequence = 0
  let runningLease
  const completion = (executionId, disposition) => ({
    executionId, terminal: true, fenced: true, durable: true, disposition,
  })
  return {
    kind: 'in-process-simulation', starts, stops, batches, phase,
    async start({ leaseId }) {
      if (stopped.has(leaseId) || runningLease) throw Error('simulation_start_fenced')
      runningLease = leaseId
      starts.push(leaseId)
      phase.set(leaseId, { phase: 'allocating', at: now() })
    },
    async observe({ leaseId }) {
      const observation = phase.get(leaseId)
      const status = stopped.has(leaseId) ? { phase: 'stopped', fenced: true }
        : observation ? (launch?.(observation, now()) ?? observation) : { phase: 'starting' }
      return { ...status, leaseId, sequence: ++sequence }
    },
    async stop({ leaseId }) {
      stops.push(leaseId)
      stopped.add(leaseId)
      if (runningLease === leaseId) runningLease = undefined
    },
    async generate() { throw Error('shared_dispatch_required') },
    async generateBatch({ leaseId, requests }) {
      if (runningLease !== leaseId) throw Error('simulation_lease_stopped')
      batches.push(requests.map(({ jobId, owner }) => ({ jobId, owner })))
      return Promise.all(requests.map(async request => {
        const { jobId, executionId, referenceSha256, signal } = request
        const identity = { jobId, executionId, referenceSha256 }
        active.add(executionId)
        try {
          const wav = await generate(request)
          if (signal.aborted || stopped.has(leaseId)) throw Error('simulation_generation_stopped')
          return { ...identity, status: 'succeeded', wav, completion: completion(executionId),
            outputSha256: createHash('sha256').update(wav).digest('hex') }
        } catch {
          return { ...identity, status: signal.aborted ? 'cancelled' : 'failed', wav: null,
            completion: completion(executionId) }
        } finally { active.delete(executionId) }
      }))
    },
    async reconcile({ executionId }) {
      if (!active.has(executionId)) return completion(executionId, 'absent_fenced')
    },
  }
}
module.exports = { attachSharedGpuState, createSharedGpuSimulation }
