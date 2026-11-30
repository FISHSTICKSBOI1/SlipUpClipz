const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, deferred, wav } = require('./fixtures.cjs')
const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
const tick = () => new Promise(r => setImmediate(r))
const completion = request => ({ executionId: request.executionId, terminal: true, fenced: true, durable: true })

test('authenticated terminal receipt for different audio releases occupancy without capturing credits', async () => {
  const { PROFILE_DIGEST } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
  const f = await fixture()
  await f.purchase()
  f.provider.generate = async request => ({ wav: wav(), completion: { ...completion(request), evidence: {
    kind: 'simulation', protocol: 'slipup-gpu-simulation-v1', receiptId: '00000000-0000-4000-8000-000000000001',
    sha256: 'a'.repeat(64), profileDigest: PROFILE_DIGEST, resultSha256: 'b'.repeat(64),
  } } })
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).chargedCredits, 0)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'released')
  assert.equal((await f.service.balance('alice-token')).available, 10)
})

test('an earlier stored receipt controls output even if a replay supplies a different valid digest', async () => {
  const { PROFILE_DIGEST, digest } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
  const f = await fixture()
  await f.purchase()
  const bytes = wav()
  const evidence = { kind: 'simulation', protocol: 'slipup-gpu-simulation-v1',
    receiptId: '00000000-0000-4000-8000-000000000001', sha256: 'a'.repeat(64), profileDigest: PROFILE_DIGEST }
  f.provider.generate = async request => {
    const port = require('../../netlify/lib/cloud-ai/memory-port.cjs').memoryPort(f.repository)
    await port.complete({ id: request.jobId, at: f.now(), ack: {
      ...completion(request), evidence: { ...evidence, resultSha256: 'b'.repeat(64) },
    } })
    return { wav: bytes, completion: { ...completion(request), evidence: { ...evidence, resultSha256: digest(bytes) } } }
  }
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal(f.outputs.size, 0)
  assert.equal((await f.service.balance('alice-token')).available, 10)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
})
const sleep = ms => new Promise(r => setTimeout(r, ms))

for (const stop of ['cancel', 'timeout']) test(`reference stays readable by occupied provider after ${stop}`, async () => {
  const f = await fixture({ policy: { executionTimeoutMs: 10 } }); await f.purchase()
  const started = deferred(), resume = deferred()
  f.provider.generate = async request => {
    assert.deepEqual(f.references.get(request.referenceId).wav, wav())
    started.resolve(); await resume.promise
    // The provider actually consumes the bytes after customer termination.
    assert.deepEqual(f.references.get(request.referenceId).wav, wav())
    return { wav: wav(), completion: completion(request) }
  }
  const input = await f.request(), job = await f.service.createJob('alice-token', input)
  const run = f.service.runJob(job.id); await started.promise
  if (stop === 'cancel') await f.service.cancelJob('alice-token', job.id)
  await run; await f.service.sweep()
  assert.equal(f.references.has(input.referenceId), true)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanup.referencePending, true)
  resume.resolve(); await tick(); await f.service.sweep()
  assert.equal(f.references.size, 0)
  assert.equal((await f.service.balance('alice-token')).available, 10)
})

test('queued HTTP acknowledgement is not definitive provider completion', async () => {
  const f = await fixture(); await f.purchase()
  f.provider.generate = async () => ({ status: 'queued', providerJobId: 'accepted' })
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  assert.equal(f.references.size, 1)
})

test('trusted completion releases capacity even when the audio is invalid', async () => {
  const f = await fixture(); await f.purchase()
  f.provider.generate = async request => ({ wav: Buffer.from('invalid'), completion: completion(request) })
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  const record = f.repository.snapshot().jobs.get(job.id)
  assert.equal(record.providerState, 'released')
  assert.equal(record.providerCompletion.executionId, record.executionId)
  assert.equal(record.status, 'failed'); assert.equal(f.references.size, 0)
})

test('valid WAV cannot substitute for a matching durable execution acknowledgement', async () => {
  for (const patch of [{ executionId: 'wrong-attempt' }, { durable: false }, { terminal: false }, { fenced: false }]) {
    const f = await fixture(); await f.purchase()
    f.provider.generate = async request => ({ wav: wav(), completion: { ...completion(request), ...patch } })
    const job = await f.service.createJob('alice-token', await f.request())
    await f.service.runJob(job.id)
    const current = f.repository.snapshot().jobs.get(job.id)
    assert.equal(current.providerState, 'occupied'); assert.equal(current.providerCompletion, undefined)
    assert.equal(current.status, 'failed'); assert.equal(f.references.size, 1)
    assert.equal((await f.service.balance('alice-token')).available, 10)
  }
})

test('crash recovery retains reference until durable fenced completion is recorded', async () => {
  const f = await fixture(); await f.purchase()
  const input = await f.request(), job = await f.service.createJob('alice-token', input)
  await f.repository.transaction(s => Object.assign(s.jobs.get(job.id), {
    status: 'running', providerState: 'occupied', executionId: 'crashed', runUntil: f.now() - 1,
  }))
  const restarted = createCloudService(f.dependencies)
  f.provider.reconcile = async () => ({ ...completion({ executionId: 'crashed' }), durable: false })
  await restarted.sweep()
  assert.deepEqual(f.references.get(input.referenceId).wav, wav())
  f.provider.reconcile = async request => completion(request)
  await restarted.sweep(); await restarted.sweep()
  assert.equal(f.references.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).providerCompletion.executionId, 'crashed')
})

test('caller abort bounds download and verification, including late rejection', async () => {
  const f = await fixture(); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request()); await f.service.runJob(job.id)
  const readStarted = deferred(), verifyStarted = deferred(), readDone = deferred(), verifyDone = deferred()
  f.media.readOutput = () => { readStarted.resolve(); return readDone.promise }
  const service = createCloudService({ ...f.dependencies, verifyPurchase: () => { verifyStarted.resolve(); return verifyDone.promise } })
  const controller = new AbortController()
  const read = service.readOutput('alice-token', job.id, { signal: controller.signal }).catch(e => e.code)
  const grant = service.grantPurchase('proof', { signal: controller.signal }).catch(e => e.code)
  await Promise.all([readStarted.promise, verifyStarted.promise]); controller.abort()
  assert.deepEqual(await Promise.all([read, grant]), ['generation_stopped', 'generation_stopped'])
  readDone.reject(new Error('late read')); verifyDone.reject(new Error('late verify'))
  await tick(); await tick()
  assert.equal((await service.balance('alice-token')).available, 9)
})

test('download and payment verification time out and abort without late grants', async () => {
  const f = await fixture({ policy: { storageTimeoutMs: 10, paymentVerificationTimeoutMs: 10 } }); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request()); await f.service.runJob(job.id)
  let readSignal, verifySignal
  f.media.readOutput = (_id, options) => { readSignal = options?.signal; return new Promise(() => {}) }
  const proof = deferred()
  const service = createCloudService({ ...f.dependencies, verifyPurchase: (_proof, options) => {
    verifySignal = options?.signal; return proof.promise
  } })
  const read = service.readOutput('alice-token', job.id).catch(e => e.code)
  const grant = service.grantPurchase('proof').catch(e => e.code)
  assert.equal(await Promise.race([read, sleep(100).then(() => 'hung')]), 'storage_timeout')
  assert.equal(await Promise.race([grant, sleep(100).then(() => 'hung')]), 'payment_verification_timeout')
  assert.equal(readSignal.aborted, true); assert.equal(verifySignal.aborted, true)
  proof.resolve({ owner: 'alice', provider: 'stripe', transactionId: 'late', status: 'paid', credits: 100 })
  await tick()
  assert.equal((await service.balance('alice-token')).available, 9)
  assert.equal((await service.grantPurchase('proof')).applied, true)
  assert.equal((await service.grantPurchase('proof')).applied, false)
})

test('late rejected race losers do not produce unhandled rejections', async () => {
  const f = await fixture({ policy: { executionTimeoutMs: 10, storageTimeoutMs: 10 } }); await f.purchase()
  const events = [], listener = error => events.push(error)
  process.on('unhandledRejection', listener)
  try {
    const provider = deferred()
    f.provider.generate = () => provider.promise
    const first = await f.service.createJob('alice-token', await f.request('1'))
    await f.service.runJob(first.id)
    provider.reject(new Error('late network failure')); await tick(); await tick()
    // Isolate storage case in a separate fixture: unknown GPU occupancy stays held.
    const g = await fixture({ policy: { storageTimeoutMs: 10 } }); await g.purchase()
    const storage = deferred(); g.media.putOutput = () => storage.promise
    const second = await g.service.createJob('alice-token', await g.request())
    await g.service.runJob(second.id)
    storage.reject(new Error('late storage failure')); await tick(); await tick()
    assert.deepEqual(events, [])
  } finally { process.off('unhandledRejection', listener) }
})
