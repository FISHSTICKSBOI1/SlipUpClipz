'use strict'

const { setTimeout: sleep } = require('node:timers/promises')
const { bounded, error } = require('./protocol.cjs')
const { digest, PROFILE_DIGEST } = require('./profile.cjs')
const { inspectWav } = require('../wav.cjs')
const { createChannel, terminal } = require('./controller.cjs')
const { createWorkerSupervisor } = require('./supervisor.cjs')
const { isIsolatedSaladProvider } = require('./salad-shared.cjs')
const { requestDigest } = require('../references.cjs')
const { isSyntheticPilotPolicy } = require('../synthetic-pilot-policy.cjs')

const brand = new WeakSet()
const syntheticPolicies = new WeakMap()
const matches = (worker, found) => worker?.id && worker.id === found?.id &&
  worker.hostGeneration === found.hostGeneration
const sha = /^[a-f0-9]{64}$/
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// The controller is durable. This single-slot handoff is deliberately disposable.
// After process loss, reconcile the old execution. Never reconstruct or resubmit it.
function createPilotWorkerBroker({ client, activeWorker, readReference, syntheticPolicy, now = Date.now }) {
  if (![client, activeWorker, readReference].every(port => typeof port === 'function') ||
      (syntheticPolicy !== undefined && !isSyntheticPilotPolicy(syntheticPolicy))) {
    throw error('controller_configuration')
  }
  let slot

  function completion(row, identity) {
    if (row?.jobId !== identity.jobId || row.executionId !== identity.executionId ||
        !terminal(row.state) || row.terminal !== true || row.durable !== true || row.fenced !== true ||
        row.profileDigest !== PROFILE_DIGEST || !id.test(row.receiptId ?? '') ||
        (row.state === 'succeeded' && !sha.test(row.resultHash ?? ''))) return null
    return {
      executionId: row.executionId, terminal: true, fenced: true, durable: true,
      disposition: row.state === 'absent_fenced' ? 'absent_fenced' : 'terminal',
      evidence: {
        kind: syntheticPolicy ? 'synthetic-pilot' : 'supervised-pilot',
        protocol: 'slipup-cloud-pilot-v1', receiptId: row.receiptId,
        profileDigest: PROFILE_DIGEST, sha256: digest(JSON.stringify(row)),
        ...(row.state === 'succeeded' && { resultSha256: row.resultHash }),
      },
    }
  }

  async function generate(leaseId, request) {
    if (slot || request.signal.aborted || !id.test(leaseId) || request.deadline <= now()) {
      throw error('controller_capacity')
    }
    const { jobId, executionId, owner, referenceId, referenceSha256, text, refText, language, model, deadline } = request
    const assignment = { jobId, executionId, owner, referenceId, referenceSha256, text, refText, language, model, deadline }
    syntheticPolicy?.assertFixture(owner, referenceSha256, requestDigest(assignment))
    const fingerprint = digest(JSON.stringify([owner, referenceSha256, text, refText]))
    const pending = { leaseId, assignment, fingerprint }
    slot = pending
    try {
      pending.worker = await activeWorker({ leaseId, signal: request.signal })
      if (!id.test(pending.worker?.id ?? '') || !id.test(pending.worker.hostGeneration ?? '') || request.signal.aborted) {
        throw error('controller_authentication')
      }
      const { id: workerId, hostGeneration } = pending.worker
      await client('submit', { jobId, executionId }, { profileDigest: PROFILE_DIGEST, fingerprint,
        targetWorker: { id: workerId, hostGeneration } })
      return await bounded(signal => new Promise((resolve, reject) => {
        if (signal.aborted) { reject(error('generation_stopped')); return }
        pending.publish = resolve
      }), deadline - now(), request.signal)
    } finally { if (slot === pending) slot = undefined }
  }

  async function authorize(worker, current, signal) {
    const registered = await activeWorker({ leaseId: current.leaseId, signal })
    if (slot !== current || signal.aborted || current.assignment.deadline <= now() ||
        worker.expiresAt <= now() || !matches(worker, current.worker) || !matches(worker, registered)) {
      throw error('controller_authentication')
    }
  }

  return Object.freeze({
    generate,
    async authorizeUpload({ worker, executionId, signal }) {
      const current = slot
      if (!current?.issued || current.assignment.executionId !== executionId || current.delivered) {
        throw error('controller_invalid_request')
      }
      await authorize(worker, current, signal)
      if (current.uploading || current.delivered) throw error('controller_capacity')
      current.uploading = true
      return () => { current.uploading = false }
    },
    async reconcile(input) {
      const row = await client(input.cancel ? 'cancel' : 'status', {
        jobId: input.jobId, executionId: input.executionId,
      })
      return completion(row, input)
    },
    async handleWorker({ worker, operation, executionId, bytes, signal }) {
      const current = slot
      if (!current?.publish && operation === 'assignment') return null
      if (!current?.publish) throw error('controller_invalid_request')
      await authorize(worker, current, signal)
      const assignment = current.assignment
      if (operation === 'assignment') {
        if (current.issued) return null
        current.issued = true
        return assignment
      }
      if (!current.issued || executionId !== assignment.executionId) throw error('controller_invalid_request')
      const row = await client('status', { jobId: assignment.jobId, executionId })
      if (row?.owner !== worker.id || row.hostGeneration !== worker.hostGeneration ||
          row.fingerprint !== current.fingerprint) throw error('controller_authentication')
      if (operation === 'reference' && row.state === 'running' && !row.cancel) {
        const wav = await readReference({ ...assignment, signal })
        inspectWav(wav, { reference: true })
        if (digest(wav) !== assignment.referenceSha256) throw error('invalid_reference')
        await authorize(worker, current, signal)
        return wav
      }
      const receipt = completion(row, assignment)
      if (operation !== 'result' || !receipt || current.delivered) throw error('controller_invalid_receipt')
      if (row.state === 'succeeded') {
        inspectWav(bytes)
        if (digest(bytes) !== row.resultHash) throw error('controller_invalid_receipt')
      } else if (bytes.length) throw error('controller_invalid_receipt')
      await authorize(worker, current, signal)
      if (current.delivered) throw error('controller_invalid_receipt')
      current.delivered = true
      current.publish({
        jobId: assignment.jobId, executionId, referenceSha256: assignment.referenceSha256,
        status: row.state === 'succeeded' || row.state === 'cancelled' ? row.state : 'failed', completion: receipt,
        wav: row.state === 'succeeded' ? bytes : null,
        ...(row.state === 'succeeded' && { outputSha256: row.resultHash }),
      })
      return { received: true }
    },
  })
}

function createIsolatedHostedProvider({ lifecycle, broker, syntheticPolicy }) {
  if (!isIsolatedSaladProvider(lifecycle) || typeof broker?.generate !== 'function' ||
      typeof broker?.reconcile !== 'function' || (syntheticPolicy !== undefined && !isSyntheticPilotPolicy(syntheticPolicy))) {
    throw error('controller_configuration')
  }
  const provider = Object.freeze({
    ...lifecycle,
    generate() { throw error('shared_dispatch_required') },
    generateBatch({ leaseId, requests }) {
      if (requests.length !== 1) throw error('controller_capacity')
      return Promise.all([broker.generate(leaseId, requests[0])])
    },
    reconcile: request => broker.reconcile(request),
  })
  brand.add(provider)
  if (syntheticPolicy) syntheticPolicies.set(provider, syntheticPolicy)
  return provider
}

// One poll at a time in the trusted supervisor process. The runtime is the
// existing fenced launcher, separate from the mTLS and frame credentials.
function createPilotWorker({ transport, key, workerId, runtime }) {
  const channel = createChannel({ controller: transport, role: 'worker', key })
  const supervisor = createWorkerSupervisor({ channel, workerId, runtime,
    readReference: ({ executionId }) => transport.pilot('reference', executionId) })
  let busy = false
  return Object.freeze({
    async poll(signal) {
      if (busy || signal?.aborted) return false
      busy = true
      try {
        const assignment = await transport.pilot('assignment')
        if (!assignment || signal?.aborted) return false
        const result = await supervisor.run({ ...assignment, signal })
        await transport.pilot('result', assignment.executionId, result.wav ?? Buffer.alloc(0))
        return true
      } finally { busy = false }
    },
  })
}

module.exports = { createPilotWorkerBroker, createPilotWorker, createIsolatedHostedProvider,
  isIsolatedHostedProvider: provider => brand.has(provider), syntheticPolicyFor: provider => syntheticPolicies.get(provider) }
