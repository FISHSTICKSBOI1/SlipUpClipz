'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { requestDigest } = require('../../netlify/lib/cloud-ai/references.cjs')
const { createPrivateReferenceStore } = require('./private-reference-store.cjs')
const { fixture, wav, deferred } = require('./fixtures.cjs')
const { attachSharedGpuState, createSharedGpuSimulation } = require('./shared-gpu-simulation.cjs')

async function harness(overrides = {}) {
  const f = await fixture()
  await f.purchase()
  await f.purchase('bob', 10, 'purchase-2')
  attachSharedGpuState(f.repository, f.now)
  const storage = createPrivateReferenceStore()
  const entered = deferred()
  const implementation = { async generate(request, bytes) { return bytes } }
  const provider = createSharedGpuSimulation({ now: f.now, async generate(request) {
    const bytes = await service.readReferenceForExecution({ ...request, sha256: request.referenceSha256 })
    const other = request.owner === 'alice' ? 'bob' : 'alice'
    await assert.rejects(service.readReferenceForExecution({
      ...request, owner: other, sha256: request.referenceSha256,
    }))
    entered.resolve()
    return implementation.generate(request, bytes)
  } })
  const start = () => createCloudService({ ...f.dependencies, provider, referenceStorage: storage,
    policy: { maxActiveGlobal: 12, maxActivePerAccount: 2 },
    async authenticate(token) {
      const match = /^(alice|bob|synthetic\d+)-token$/.exec(token)
      return match && { subject: match[1], cloudAllowed: true, expiresAt: f.now() + 60_000 }
    },
    sharedGpu: { gpuClass: 'synthetic-4090', hourlyMicros: 440000, dailyBudgetMicros: 1000000, ...overrides } })
  const service = start()
  let sequence = 0
  async function stage(owner) {
    const token = owner + '-token', id = ++sequence, audio = wav()
    audio.writeInt16LE(id * 100, 44)
    const sha256 = createHash('sha256').update(audio).digest('hex')
    const input = { idempotencyKey: 'request-' + id, consentId: 'consent-' + id,
      text: 'Synthetic output ' + id, refText: 'Synthetic reference ' + id }
    const proof = { consentId: input.consentId, sha256, requestDigest: requestDigest(input) }
    await f.repository.transaction(s => s.consents.set(proof.consentId, {
      owner, referenceSha256: sha256, requestDigest: proof.requestDigest, status: 'verified',
      scope: 'voice-cloning', evidenceId: 'synthetic-evidence', expiresAt: f.now() + 3_600_000,
    }))
    const grant = await service.authorizeReference(token, proof)
    await service.stageReference(token, grant.referenceId, audio)
    return { token, audio, input: { ...input, referenceId: grant.referenceId } }
  }
  async function submit(owner) {
    const item = await stage(owner)
    return { ...item, job: await service.createJob(item.token, item.input) }
  }
  async function ready() {
    await service.requestCapacity('alice-token')
    provider.phase.set(provider.starts.at(-1), { phase: 'ready' })
    await service.reconcileCapacity()
  }
  return { ...f, start, service, provider, ready, stage, submit, implementation, entered }
}

test('authentication and explicit startup, deduplication across services, and observed progress without credits', async () => {
  const h = await harness()
  const other = h.start()
  const route = createCloudHandler({ service: h.service, enabled: true })
  const call = (httpMethod, token, body) => route({ path: '/cloud-ai/capacity', httpMethod,
    headers: { authorization: 'Bearer ' + token }, body })
  assert.equal((await call('POST', 'forged')).statusCode, 401)
  assert.equal((await call('POST', 'alice-token', '{"priority":"batch"}')).statusCode, 400)
  assert.deepEqual(JSON.parse((await call('GET', 'alice-token')).body), { phase: 'stopped' })
  assert.equal(h.provider.starts.length, 0)
  const first = await h.stage('alice')
  await assert.rejects(h.service.createJob(first.token, first.input), { code: 'cloud_worker_not_ready' })
  await Promise.all([call('POST', 'alice-token'), other.requestCapacity('bob-token'), h.service.requestCapacity('alice-token')])
  assert.equal(h.provider.starts.length, 1)
  h.provider.phase.set(h.provider.starts[0], { phase: 'downloading', downloadPercent: 39, secret: 'private' })
  await other.reconcileCapacity()
  assert.deepEqual(await h.service.capacityStatus('bob-token'), { phase: 'downloading', downloadPercent: 39 })
  assert.deepEqual(await h.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('batch dispatch is immediate for one ready job and maps out-of-order responses to their own accounts', async () => {
  const h = await harness()
  await h.ready()
  const single = await h.submit('alice')
  assert.equal(await h.service.workOnce(), true)
  assert.equal(h.provider.batches[0].length, 1)
  const alice = await h.submit('alice'), bob = await h.submit('bob')
  const generate = h.provider.generateBatch
  h.provider.generateBatch = async input => (await generate(input)).reverse()
  await Promise.all([h.service.workOnce(), h.start().workOnce()])
  assert.equal(h.provider.batches.length, 2)
  assert.deepEqual(h.provider.batches[1].map(x => x.owner), ['alice', 'bob'])
  for (const { token, job, audio } of [alice, bob]) assert.deepEqual(await h.service.readOutput(token, job.id), audio)
  await assert.rejects(h.service.readOutput('alice-token', bob.job.id), { code: 'job_not_found' })
  assert.deepEqual(await h.service.balance('alice-token'), { available: 8, reserved: 0 })
  assert.deepEqual(await h.service.balance('bob-token'), { available: 9, reserved: 0 })
})

test('cancellation and interruption release reservations and do not replay dispatched work', async () => {
  const h = await harness()
  await h.ready()
  const gate = deferred()
  h.implementation.generate = async (r, audio) => { await gate.promise; return audio }
  const alice = await h.submit('alice'), bob = await h.submit('bob')
  const worker = h.service.workOnce()
  await h.entered.promise
  assert.equal((await h.service.cancelJob(alice.token, alice.job.id)).status, 'cancelled')
  h.provider.phase.set(h.provider.starts[0], { phase: 'interrupted' })
  await h.service.reconcileCapacity()
  await h.service.reconcileCapacity()
  gate.resolve()
  await worker
  await h.service.sweep()
  assert.equal((await h.service.getJob(bob.token, bob.job.id)).status, 'failed')
  for (const token of [alice.token, bob.token]) assert.deepEqual(await h.service.balance(token), { available: 10, reserved: 0 })
  assert.equal(h.provider.batches.length, 1)
  await h.start().requestCapacity('bob-token')
  assert.equal(h.provider.starts.length, 2)
})

test('bad output identity fails the batch without capturing either reservation', async () => {
  const h = await harness()
  await h.ready()
  const alice = await h.submit('alice'), bob = await h.submit('bob')
  const generate = h.provider.generateBatch
  h.provider.generateBatch = async input => {
    const receipts = await generate(input)
    receipts[0].executionId = receipts[1].executionId
    return receipts
  }
  await h.service.workOnce()
  await h.service.sweep()
  assert.equal(h.outputs.size, 0)
  for (const item of [alice, bob]) {
    assert.equal((await h.service.getJob(item.token, item.job.id)).status, 'failed')
    assert.deepEqual(await h.service.balance(item.token), { available: 10, reserved: 0 })
  }
})

test('one failed item releases its reservation while another captures its own successful WAV', async () => {
  const h = await harness()
  await h.ready()
  h.implementation.generate = async (request, audio) => {
    if (request.owner === 'alice') throw Error('synthetic_failure')
    return audio
  }
  const alice = await h.submit('alice'), bob = await h.submit('bob')
  await h.service.workOnce()
  assert.equal((await h.service.getJob(alice.token, alice.job.id)).status, 'failed')
  assert.deepEqual(await h.service.balance(alice.token), { available: 10, reserved: 0 })
  assert.deepEqual(await h.service.readOutput(bob.token, bob.job.id), bob.audio)
  assert.deepEqual(await h.service.balance(bob.token), { available: 9, reserved: 0 })
})

test('20-minute idle shutdown requires an empty queue, and a daily budget survives stop and restart', async () => {
  const h = await harness({ dailyBudgetMicros: 670000 })
  await h.ready()
  // Keep startup/worker observations fresh with the transaction clock.
  for (let minute = 0; minute < 19; minute++) {
    h.advance(60000); await h.service.reconcileCapacity()
  }
  const item = await h.submit('alice')
  h.advance(60000)
  await h.service.reconcileCapacity()
  assert.equal(h.provider.stops.length, 0)
  await h.service.cancelJob(item.token, item.job.id)
  await h.service.reconcileCapacity()
  h.advance(20 * 60000 - 1)
  await h.service.reconcileCapacity()
  assert.equal(h.provider.stops.length, 0)
  h.advance(1)
  await h.service.reconcileCapacity()
  await h.service.reconcileCapacity()
  assert.equal(h.provider.stops.length, 1)
  await assert.rejects(h.start().requestCapacity('alice-token'), { code: 'cloud_infrastructure_budget' })
  h.advance(86400000)
  await h.start().requestCapacity('alice-token')
  assert.equal(h.provider.starts.length, 2)
})

test('lost Start response is never replayed, and emergency shutdown remains latched', async () => {
  const h = await harness()
  const start = h.provider.start
  h.provider.start = async input => { await start(input); throw Error('lost response') }
  await h.service.requestCapacity('alice-token')
  await h.start().requestCapacity('bob-token')
  assert.equal(h.provider.starts.length, 1)
  await h.service.emergencyStop()
  await h.start().reconcileCapacity()
  assert.deepEqual(await h.service.capacityStatus('alice-token'), { phase: 'disabled' })
  await assert.rejects(h.start().requestCapacity('bob-token'), { code: 'cloud_capacity_disabled' })
})

test('unconfirmed Stop retains the lease and rejects new jobs near the infrastructure deadline', async () => {
  const h = await harness({ maximumMinutes: 40 })
  await h.ready()
  const originalStop = h.provider.stop
  h.provider.stop = async () => { throw Error('transport_offline') }
  h.advance(36 * 60000)
  await h.service.reconcileCapacity()
  const queued = await h.stage('alice')
  await assert.rejects(h.service.createJob(queued.token,queued.input), {code:'cloud_worker_not_ready'})
  h.advance(4 * 60000)
  await h.service.reconcileCapacity()
  assert.deepEqual(await h.start().requestCapacity('bob-token'), {phase:'stopping'})
  assert.equal(h.provider.starts.length,1)
  h.provider.stop = originalStop
  h.advance(10000)
  await h.service.reconcileCapacity()
  await h.service.reconcileCapacity()
  assert.deepEqual(await h.service.capacityStatus('alice-token'), {phase:'stopped'})
})

test('the 30-minute pilot deadline overrides demand and the 20-minute idle window', async () => {
  const h = await harness({ startupMinutes: 8, idleMinutes: 20, maximumMinutes: 30 })
  await h.ready()
  h.advance(11 * 60_000)
  await h.service.reconcileCapacity()
  const output = deferred()
  h.implementation.generate = () => output.promise
  const item = await h.submit('alice')
  const work = h.service.workOnce()
  try {
    await h.entered.promise
    h.advance(19 * 60_000 - 1)
    await h.service.reconcileCapacity()
    assert.equal(h.provider.stops.length, 0)
    h.advance(1)
    await h.service.reconcileCapacity()
    assert.equal(h.provider.stops.length, 1)
  } finally {
    output.resolve(item.audio)
    await work
  }
  assert.deepEqual(await h.service.balance(item.token), { available: 10, reserved: 0 })
})

test('default four and explicit eight cap batches, with at most one job per account in a turn', async () => {
  await assert.rejects(harness({ maxBatchSize: 8 }), /invalid_shared_dispatch_configuration/)
  await assert.rejects(harness({ maxBatchSize: 16, experimentalBurst: true }), /invalid_shared_dispatch_configuration/)
  for (const size of [4,8]) {
    const h = await harness(size === 8 ? { maxBatchSize: 8, experimentalBurst: true } : {})
    await h.ready()
    await h.submit('alice')
    await h.submit('alice')
    for (let n=0; n<8; n++) {
      const owner = 'synthetic'+n
      await h.purchase(owner, 2, 'synthetic-purchase-'+n)
      await h.submit(owner)
    }
    await h.service.workOnce()
    const first = h.provider.batches[0]
    assert.equal(first.length, size)
    assert.deepEqual(first.map(item=>item.owner), ['alice',...Array.from({length:size-1},(_,n)=>'synthetic'+n)])
    await h.service.workOnce()
    assert.equal(h.provider.batches[1][0].owner, 'alice')
  }
})
