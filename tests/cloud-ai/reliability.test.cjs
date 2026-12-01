'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, deferred, wav, completedExecution } = require('./fixtures.cjs')
const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
const tick = () => new Promise(resolve => setImmediate(resolve))
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code)
const timeoutPolicy = { executionTimeoutMs: 10, storageTimeoutMs: 10, reconciliationTimeoutMs: 10 }
const walletRestored = f => f.service.balance('alice-token').then(b => assert.deepEqual(b, { available: 10, reserved: 0 }))

test('10 ms storage deadline releases reservation even when putOutput never settles', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: timeoutPolicy }); await f.purchase()
  const writing = deferred()
  f.media.putOutput = () => { writing.resolve(); return new Promise(() => {}) }
  const job = await f.service.createJob('alice-token', await f.request())
  const run = f.service.runJob(job.id); await writing.promise
  assert.equal((await f.service.balance('alice-token')).reserved, 1)
  await run
  const result = await f.service.getJob('alice-token', job.id)
  assert.equal(result.status, 'failed'); assert.equal(result.error, 'storage_timeout')
  await walletRestored(f)
  const record = f.repository.snapshot().jobs.get(job.id)
  assert.equal(record.providerState, 'released')
  assert.equal(record.writeState, 'pending')
  assert.equal(record.cleanup.outputPending, true)
})

test('provider deadline has a separate code and retains occupancy after local timeout', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: { ...timeoutPolicy, maxActiveGlobal: 1 } }); await f.purchase()
  f.provider.generate = () => new Promise(() => {})
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).error, 'provider_timeout')
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  await walletRestored(f)
  await rejects(f.service.createJob('alice-token', await f.request('2')), 'concurrency_limited')
})

test('late durable storage completion after timeout never captures credits', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: timeoutPolicy }); await f.purchase()
  const complete = deferred(), put = f.media.putOutput
  f.media.putOutput = async (...args) => { await complete.promise; return put(...args) }
  const input = await f.request(), job = await f.service.createJob('alice-token', input)
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).error, 'storage_timeout')
  complete.resolve(); await tick()
  assert.equal(f.outputs.size, 0)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  assert.equal((await f.service.createJob('alice-token', input)).id, job.id)
  await f.service.runJob(job.id); await f.service.sweep()
  assert.equal(f.calls.length, 1)
  await walletRestored(f)
})

test('missing durability or mismatched write acknowledgement cannot capture credits', async () => {
  for (const response of [undefined, { durable: false, closed: true }, { writeId: 'wrong', durable: true, closed: true }]) {
    const f = await fixture(); await f.purchase()
    f.media.putOutput = async () => response
    const job = await f.service.createJob('alice-token', await f.request())
    await f.service.runJob(job.id)
    assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
    assert.equal(f.repository.snapshot().jobs.get(job.id).writeState, 'pending')
    await walletRestored(f)
  }
})

test('total job TTL also bounds persistence even when the storage timeout is longer', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: { jobTtlMs: 10, storageTimeoutMs: 1000 } }); await f.purchase()
  f.media.putOutput = () => new Promise(() => {})
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  await walletRestored(f)
})

test('cancellation returns during a stuck write and cleans a late successful write without capture', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: timeoutPolicy }); await f.purchase()
  const started = deferred(), complete = deferred(), put = f.media.putOutput
  f.media.putOutput = async (...args) => { started.resolve(); await complete.promise; return put(...args) }
  const request = await f.request(), job = await f.service.createJob('alice-token', request)
  const run = f.service.runJob(job.id); await started.promise
  await Promise.all([f.service.cancelJob('alice-token', job.id), f.service.cancelJob('alice-token', job.id)])
  await run; await walletRestored(f)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.outputPending, true)
  complete.resolve(); await tick()
  assert.equal(f.outputs.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).writeState, 'closed')
  assert.equal((await f.service.createJob('alice-token', request)).status, 'cancelled')
  await f.service.runJob(job.id); await f.service.sweep()
  assert.equal(f.repository.snapshot().ledger.filter(e => e.kind === 'capture').length, 0)
  assert.equal(f.repository.snapshot().ledger.filter(e => e.kind === 'release').length, 1)
})

test('separate workers cannot exceed one GPU slot after cancelling an in-flight job', async () => {
  const f = await fixture({ policy: { maxActiveGlobal: 1 } }); await f.purchase()
  const other = createCloudService(f.dependencies), started = deferred(), complete = deferred()
  let calls = 0
  f.provider.generate = request => { calls++; started.resolve(); return complete.promise.then(bytes => completedExecution(request, bytes)) }
  const job = await f.service.createJob('alice-token', await f.request())
  const run = f.service.runJob(job.id); await started.promise
  await other.cancelJob('alice-token', job.id)
  await other.runJob(job.id)
  await rejects(other.createJob('alice-token', await f.request('2')), 'concurrency_limited')
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  await other.sweep() // Missing reconciliation adapter is not permission to free capacity.
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  complete.resolve(wav()); await run
  assert.equal(calls, 1)
  const next = await other.createJob('alice-token', await f.request('3'))
  assert.equal(next.status, 'queued')
  await walletRestoredAfterCancel(other, next.id)
})
async function walletRestoredAfterCancel(service, id) {
  await service.cancelJob('alice-token', id)
  assert.deepEqual(await service.balance('alice-token'), { available: 10, reserved: 0 })
}

test('concurrent admissions and duplicate workers respect one GPU slot', async () => {
  const f = await fixture({ policy: { maxActiveGlobal: 1 } }); await f.purchase()
  const other = createCloudService(f.dependencies)
  const inputs = await Promise.all([f.request('1'), f.request('2')])
  const results = await Promise.allSettled([f.service.createJob('alice-token', inputs[0]), other.createJob('alice-token', inputs[1])])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'concurrency_limited')
  const job = results.find(r => r.status === 'fulfilled').value
  await Promise.all([f.service.runJob(job.id), other.runJob(job.id)])
  assert.equal(f.calls.length, 1)
})

test('provider transport failure needs exact fenced terminal acknowledgement to free capacity', async () => {
  const f = await fixture({ policy: { maxActiveGlobal: 1 } }); await f.purchase()
  f.provider.generate = async () => { throw new Error('lost provider connection') }
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  const executionId = f.repository.snapshot().jobs.get(job.id).executionId
  for (const ack of [null, { executionId, terminal: false, fenced: true },
    { executionId: 'wrong', terminal: true, fenced: true }, { executionId, terminal: true }]) {
    f.provider.reconcile = async () => ack
    await f.service.sweep()
    assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  }
  f.provider.reconcile = async input => {
    assert.equal(input.cancel, true)
    return { executionId: input.executionId, terminal: true, fenced: true, durable: true }
  }
  await f.service.sweep(); await f.service.sweep()
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'released')
  f.provider.generate = async request => completedExecution(request)
  const next = await f.service.createJob('alice-token', await f.request('2'))
  await f.service.runJob(next.id)
  assert.equal((await f.service.getJob('alice-token', next.id)).status, 'succeeded')
  assert.deepEqual(await f.service.balance('alice-token'), { available: 9, reserved: 0 })
})

test('reference deletion failure does not suppress output deletion; retries are independent', async () => {
  const f = await fixture(); await f.purchase()
  const remove = f.media.deleteReference
  const job = await f.service.createJob('alice-token', await f.request())
  await f.media.putOutput(job.id, wav(), f.now() + 100)
  f.media.deleteReference = async () => { throw new Error('reference store unavailable') }
  await f.service.cancelJob('alice-token', job.id)
  assert.equal(f.outputs.size, 0); assert.equal(f.references.size, 1)
  assert.deepEqual(f.repository.snapshot().jobs.get(job.id).cleanup, { referencePending: true, outputPending: false })
  f.media.deleteReference = remove; await f.service.sweep()
  assert.equal(f.references.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanupPending, false)
})

test('stuck reference deletion is bounded and output cleanup is still attempted', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: timeoutPolicy }); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  await f.media.putOutput(job.id, wav(), f.now() + 100)
  f.media.deleteReference = () => new Promise(() => {})
  await f.service.cancelJob('alice-token', job.id)
  assert.equal(f.outputs.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.referencePending, true)
})

test('crash after write intent and early cleanup retains a tombstone for a late object', async () => {
  const f = await fixture(); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  // Simulate a dead worker: committed write intent, no promise callback survives.
  await f.repository.transaction(s => Object.assign(s.jobs.get(job.id), {
    status: 'running', providerState: 'released', writeState: 'pending', writeId: 'write-crashed', runUntil: f.now() + 1,
  }))
  await f.service.cancelJob('alice-token', job.id)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.outputPending, true)
  const restarted = createCloudService(f.dependencies)
  await f.media.putOutput(job.id, wav(), f.now() + 900_000)
  f.media.reconcileWrite = async ({ writeId }) => ({ writeId, closed: false, fenced: true })
  await restarted.sweep()
  assert.equal(f.outputs.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.outputPending, true)
  // Reconciliation proves the writer is permanently fenced, then a final delete.
  f.media.reconcileWrite = async ({ writeId }) => ({ writeId, closed: true, fenced: true })
  await restarted.sweep(); await restarted.sweep()
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanupPending, false)
  await walletRestored(f)
})

test('expired crashed worker releases credits but not provider capacity until reconciliation', async () => {
  const f = await fixture({ policy: { maxActiveGlobal: 1 } }); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  await f.repository.transaction(s => Object.assign(s.jobs.get(job.id), {
    status: 'running', providerState: 'occupied', executionId: 'crashed-execution', runUntil: f.now() + 10,
  }))
  f.advance(11)
  const restarted = createCloudService(f.dependencies)
  await restarted.sweep()
  await walletRestored(f)
  await rejects(restarted.createJob('alice-token', await f.request('2')), 'concurrency_limited')
  f.provider.reconcile = async ({ executionId }) => ({ executionId, terminal: true, fenced: true, durable: true })
  await restarted.sweep()
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'released')
})

test('cleanup failure preserves output retry and never deletes unrelated saved audio', async () => {
  const f = await fixture(); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  const saved = wav()
  f.outputs.set('saved-customer-clip', { wav: saved })
  await f.media.putOutput(job.id, wav(), f.now() + 100)
  const remove = f.media.deleteOutput
  f.media.deleteOutput = async () => { throw new Error('output store down') }
  await f.service.cancelJob('alice-token', job.id)
  assert.deepEqual(f.repository.snapshot().jobs.get(job.id).cleanup, { referencePending: false, outputPending: true })
  f.media.deleteOutput = remove; await f.service.sweep(); await f.service.sweep()
  assert.equal(f.outputs.size, 1)
  assert.deepEqual(f.outputs.get('saved-customer-clip').wav, saved)
})

test('stalled reconciliation cannot hang sweep or release uncertain occupancy/write intent', { timeout: 2000 }, async () => {
  const f = await fixture({ policy: timeoutPolicy }); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  await f.repository.transaction(s => Object.assign(s.jobs.get(job.id), {
    providerState: 'occupied', executionId: 'unknown-execution', writeState: 'pending', writeId: 'unknown-write',
  }))
  await f.service.cancelJob('alice-token', job.id)
  f.provider.reconcile = f.media.reconcileWrite = () => new Promise(() => {})
  await f.service.sweep()
  const current = f.repository.snapshot().jobs.get(job.id)
  assert.equal(current.providerState, 'occupied'); assert.equal(current.writeState, 'pending')
  assert.equal(current.cleanup.outputPending, true)
})

test('write reconciliation rejects stale and unfenced acknowledgements', async () => {
  const f = await fixture(); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  await f.repository.transaction(s => Object.assign(s.jobs.get(job.id), { writeState: 'pending', writeId: 'current-write' }))
  await f.service.cancelJob('alice-token', job.id)
  for (const ack of [{ writeId: 'stale-write', closed: true, fenced: true }, { writeId: 'current-write', closed: true }]) {
    f.media.reconcileWrite = async () => ack
    await f.service.sweep()
    assert.equal(f.repository.snapshot().jobs.get(job.id).writeState, 'pending')
    assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.outputPending, true)
  }
})
