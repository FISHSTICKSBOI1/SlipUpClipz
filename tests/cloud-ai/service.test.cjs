'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, wav, deferred, createMemoryRepository, completedExecution } = require('./fixtures.cjs')
const { createCloudService, MODEL } = require('../../netlify/lib/cloud-ai/service.cjs')
const { inspectWav } = require('../../netlify/lib/cloud-ai/wav.cjs')
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code)

test('successful generation reserves then captures once; private result, pinned model and prompt cleanup', async () => {
  const f = await fixture(); await f.purchase()
  const request = await f.request()
  const job = await f.service.createJob('alice-token', { ...request, cost: 0, balance: 999, owner: 'bob' })
  assert.deepEqual(await f.service.balance('alice-token'), { available: 9, reserved: 1 })
  await Promise.all([f.service.runJob(job.id), f.service.runJob(job.id)])
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].model, MODEL)
  assert.equal(MODEL.temperature, 1.05); assert.equal(MODEL.subtalker_temperature, 1.05)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 9, reserved: 0 })
  assert.deepEqual(await f.service.readOutput('alice-token', job.id), wav())
  assert.equal(f.references.size, 0)
  const saved = f.repository.snapshot().jobs.get(job.id)
  assert.equal(saved.text, undefined); assert.equal(saved.refText, undefined)
  assert.equal((await f.service.createJob('alice-token', request)).id, job.id)
  await rejects(f.service.createJob('alice-token', { ...request, text: 'Changed' }), 'idempotency_conflict')
  await rejects(f.service.readOutput('bob-token', job.id), 'job_not_found')
  await f.service.cancelJob('alice-token', job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'succeeded')
  f.advance(900_001); await f.service.sweep()
  assert.equal(f.outputs.size, 0)
  await rejects(f.service.readOutput('alice-token', job.id), 'output_unavailable')
})

test('duplicate concurrent creation, conflicting reuse and cross-account references', async () => {
  const f = await fixture(); await f.purchase()
  const request = await f.request()
  const jobs = await Promise.all(Array.from({ length: 20 }, () => f.service.createJob('alice-token', request)))
  assert.equal(new Set(jobs.map(j => j.id)).size, 1)
  assert.equal(f.repository.snapshot().ledger.filter(e => e.kind === 'reserve').length, 1)
  await rejects(f.service.createJob('bob-token', request), 'invalid_reference')
  await rejects(f.service.cancelJob('bob-token', jobs[0].id), 'job_not_found')
  await rejects(f.service.getJob('bob-token', jobs[0].id), 'job_not_found')
})

test('authentication and verified consent fail closed; a checkbox cannot grant permission', async () => {
  const f = await fixture(); await f.purchase()
  const request = await f.request()
  await rejects(f.service.createJob('client-pro-flag', request), 'unauthenticated')
  const expired = createCloudService({ ...f.dependencies, authenticate: async () => ({ subject: 'alice', expiresAt: f.now(), cloudAllowed: true }) })
  await rejects(expired.balance('token'), 'unauthenticated')
  const denied = createCloudService({ ...f.dependencies, authenticate: async () => ({ subject: 'alice', expiresAt: f.now() + 1, cloudAllowed: false }) })
  await rejects(denied.balance('token'), 'cloud_access_denied')
  for (const patch of [{ status: 'self-attested' }, { owner: 'bob' }, { referenceSha256: 'a'.repeat(64) },
    { expiresAt: f.now() }, { evidenceId: '' }, { scope: 'transcription' }]) {
    const original = f.repository.snapshot().consents.get(request.consentId)
    await f.repository.transaction(s => s.consents.set(request.consentId, { ...original, ...patch }))
    await rejects(f.service.createJob('alice-token', { ...request, consent: true }), 'verified_permission_required')
    await f.repository.transaction(s => s.consents.set(request.consentId, original))
  }
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('concurrent jobs cannot overspend and transactions roll back partial edits', async () => {
  const f = await fixture({ policy: { maxActivePerAccount: 4 } }); await f.purchase('alice', 1)
  const inputs = await Promise.all([f.request('1'), f.request('2')])
  const outcomes = await Promise.allSettled(inputs.map(r => f.service.createJob('alice-token', r)))
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(outcomes.find(r => r.status === 'rejected').reason.code, 'insufficient_credits')
  const repo = createMemoryRepository()
  await assert.rejects(repo.transaction(s => { s.accounts.set('bad', {}); throw new Error('rollback') }))
  assert.equal(repo.snapshot().accounts.size, 0)
})

test('per-account, global concurrency and rolling rate limits are atomic', async () => {
  const f = await fixture({ policy: { maxActiveGlobal: 1, maxJobsPerMinute: 2 } })
  await f.purchase(); await f.purchase('bob', 10, 'purchase-2')
  const first = await f.service.createJob('alice-token', await f.request('1'))
  await rejects(f.service.createJob('alice-token', await f.request('2')), 'concurrency_limited')
  await rejects(f.service.createJob('bob-token', await f.request('1', 'bob')), 'concurrency_limited')
  await f.service.cancelJob('alice-token', first.id)
  const second = await f.service.createJob('alice-token', await f.request('3'))
  await f.service.cancelJob('alice-token', second.id)
  await rejects(f.service.createJob('alice-token', await f.request('4')), 'rate_limited')
  f.advance(60_001)
  assert.equal((await f.service.createJob('alice-token', await f.request('5'))).status, 'queued')
})

test('verified Stripe and Store purchase identities are globally idempotent and immutable', async () => {
  const f = await fixture()
  await rejects(f.service.grantPurchase({ owner: 'alice', credits: 1000 }), 'invalid_purchase')
  const outcomes = await Promise.all(Array.from({ length: 10 }, () => f.purchase('alice', 3)))
  assert.equal(outcomes.filter(o => o.applied).length, 1)
  await rejects(f.purchase('bob', 3), 'purchase_conflict')
  await rejects(f.purchase('alice', 4), 'purchase_conflict')
  await rejects(f.purchase('alice', -1, 'invalid'), 'invalid_purchase')
  await rejects(f.purchase('alice', 1.5, 'fraction'), 'invalid_purchase')
  await f.purchase('alice', 2, 'store-1', 'microsoft-store')
  assert.deepEqual(await f.service.balance('alice-token'), { available: 5, reserved: 0 })
})

test('provider failure and invalid output never charge and remove temporary recordings', async () => {
  for (const result of ['failure', 'invalid']) {
    const f = await fixture(); await f.purchase()
    f.provider.generate = async request => { if (result === 'failure') throw new Error('GPU secret and private URL'); return completedExecution(request, Buffer.from('not WAV')) }
    const job = await f.service.createJob('alice-token', await f.request())
    await f.service.runJob(job.id)
    assert.equal((await f.service.getJob('alice-token', job.id)).error, 'generation_failed')
    assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
    assert.equal(f.references.size, result === 'failure' ? 1 : 0); assert.equal(f.outputs.size, 0)
  }
})

test('queued cancellation is idempotent and never invokes GPU', async () => {
  const f = await fixture(); await f.purchase()
  const job = await f.service.createJob('alice-token', await f.request())
  await Promise.all([f.service.cancelJob('alice-token', job.id), f.service.cancelJob('alice-token', job.id)])
  await f.service.runJob(job.id)
  assert.equal(f.calls.length, 0)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('cancellation during inference aborts local wait and discards late provider completion', async () => {
  const f = await fixture(); await f.purchase()
  const started = deferred(), completed = deferred()
  let signal
  f.provider.generate = request => { signal = request.signal; started.resolve(); return completed.promise.then(bytes => completedExecution(request, bytes)) }
  const job = await f.service.createJob('alice-token', await f.request())
  const run = f.service.runJob(job.id); await started.promise
  await f.service.cancelJob('alice-token', job.id); await run
  completed.resolve(wav()); await new Promise(resolve => setImmediate(resolve))
  assert.equal(signal.aborted, true); assert.equal(f.outputs.size, 0)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('cancellation racing output persistence cannot capture or leave an output', async () => {
  const f = await fixture(); await f.purchase()
  const writing = deferred(), resume = deferred()
  const put = f.media.putOutput
  f.media.putOutput = async (...args) => { writing.resolve(); await resume.promise; return put(...args) }
  const job = await f.service.createJob('alice-token', await f.request())
  const run = f.service.runJob(job.id); await writing.promise
  await f.service.cancelJob('alice-token', job.id)
  await run // Cancellation no longer waits for the storage adapter to finish.
  resume.resolve(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.outputs.size, 0)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'cancelled')
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('execution deadline releases credits even if GPU ignores abort', async () => {
  const f = await fixture({ policy: { executionTimeoutMs: 15 } }); await f.purchase()
  f.provider.generate = () => new Promise(() => {})
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('sweeper recovers expired queues and crashed workers without duplicate inference', async () => {
  for (const running of [false, true]) {
    const f = await fixture(); await f.purchase()
    const job = await f.service.createJob('alice-token', await f.request())
    if (running) await f.repository.transaction(s => { const j = s.jobs.get(job.id); j.status = 'running'; j.runUntil = f.now() + 10 })
    await f.media.putOutput(job.id, wav(), f.now() + 100) // Simulate write-before-crash orphan.
    f.advance(300_001); await f.service.sweep(); await f.service.sweep(); await f.service.runJob(job.id)
    assert.equal(f.calls.length, 0); assert.equal(f.outputs.size, 0); assert.equal(f.references.size, 0)
    assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
  }
})

test('consent revocation before and during inference blocks capture and deletes audio', async () => {
  for (const during of [false, true]) {
    const f = await fixture(); await f.purchase()
    const input = await f.request(), started = deferred(), done = deferred()
    f.provider.generate = request => { started.resolve(); return done.promise.then(bytes => completedExecution(request, bytes)) }
    const job = await f.service.createJob('alice-token', input)
    let run
    if (during) { run = f.service.runJob(job.id); await started.promise }
    await f.repository.transaction(s => { s.consents.get(input.consentId).status = 'revoked' })
    if (during) { done.resolve(wav()); await run } else await f.service.runJob(job.id)
    assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
    assert.equal(f.outputs.size, 0)
    assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
  }
})

test('storage outage leaves retryable cleanup; repeated sweeps do not alter credits', async () => {
  const f = await fixture(); await f.purchase()
  const remove = f.media.deleteReference
  f.media.deleteReference = async () => { throw new Error('storage down') }
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.cancelJob('alice-token', job.id)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanupPending, true)
  assert.equal(f.references.size, 1)
  f.media.deleteReference = remove; await f.service.sweep(); await f.service.sweep()
  assert.equal(f.references.size, 0)
  assert.equal(f.repository.snapshot().jobs.get(job.id).cleanupPending, false)
  assert.equal(f.repository.snapshot().ledger.filter(e => e.kind === 'release').length, 1)
})

test('canonical WAV parser checks actual duration, format, truncation and size', () => {
  assert.equal(inspectWav(wav(800), { reference: true }).durationMs, 800)
  assert.equal(inspectWav(wav(7000), { reference: true }).durationMs, 7000)
  for (const b of [wav(799), wav(7001), wav().subarray(0, 100), Buffer.alloc(2 * 1024 * 1024)]) {
    assert.throws(() => inspectWav(b, { reference: true }), { code: 'invalid_audio' })
  }
  const stereo = wav(); stereo.writeUInt16LE(2, 22)
  assert.throws(() => inspectWav(stereo), { code: 'invalid_audio' })
})

test('invalid request and malformed trusted reference metadata cannot reserve credits', async () => {
  const f = await fixture(); await f.purchase()
  const request = await f.request()
  for (const patch of [{ text: '' }, { text: 'x'.repeat(501) }, { refText: 'x'.repeat(301) },
    { referenceId: 'https://private/internal' }, { idempotencyKey: '../escape' }]) {
    await rejects(f.service.createJob('alice-token', { ...request, ...patch }), 'invalid_request')
  }
  const inspect = f.media.inspectReference
  for (const patch of [{ expiresAt: NaN }, { expiresAt: f.now() }, { durationMs: Infinity },
    { bytes: 1024 * 1024 + 1 }, { immutable: false }, { sha256: 'bad' }]) {
    f.media.inspectReference = async (...args) => ({ ...await inspect(...args), ...patch })
    await rejects(f.service.createJob('alice-token', request), 'invalid_reference')
  }
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('failed persistence after a partial write removes the orphan and does not charge', async () => {
  const f = await fixture(); await f.purchase()
  const put = f.media.putOutput
  f.media.putOutput = async (...args) => { await put(...args); throw new Error('storage acknowledgement lost') }
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  assert.equal(f.outputs.size, 0)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('separate worker instances coordinate claims and cancellation through repository state', async () => {
  const f = await fixture(); await f.purchase()
  const other = createCloudService(f.dependencies), started = deferred(), done = deferred()
  let calls = 0
  f.provider.generate = request => { calls++; started.resolve(); return done.promise.then(bytes => completedExecution(request, bytes)) }
  const job = await f.service.createJob('alice-token', await f.request())
  const run = f.service.runJob(job.id); await started.promise
  await other.runJob(job.id)
  await other.cancelJob('alice-token', job.id)
  done.resolve(wav()); await run
  assert.equal(calls, 1); assert.equal(f.outputs.size, 0)
  assert.deepEqual(await other.balance('alice-token'), { available: 10, reserved: 0 })
})

test('revocation while downloading denies delivery and sweeper deletes completed output', async () => {
  const f = await fixture(); await f.purchase()
  const request = await f.request(), job = await f.service.createJob('alice-token', request)
  await f.service.runJob(job.id)
  const reading = deferred(), resume = deferred(), read = f.media.readOutput
  f.media.readOutput = async id => { reading.resolve(); await resume.promise; return read(id) }
  const download = f.service.readOutput('alice-token', job.id)
  const denied = rejects(download, 'verified_permission_required')
  await reading.promise
  await f.repository.transaction(s => { s.consents.get(request.consentId).status = 'revoked' })
  resume.resolve(); await denied
  await f.service.sweep()
  assert.equal(f.outputs.size, 0)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 9, reserved: 0 })
})

test('output expiring during persistence cannot be charged', async () => {
  const f = await fixture({ policy: { outputTtlMs: 5 } }); await f.purchase()
  const put = f.media.putOutput
  f.media.putOutput = async (...args) => { const receipt = await put(...args); f.advance(6); return receipt }
  const job = await f.service.createJob('alice-token', await f.request())
  await f.service.runJob(job.id)
  assert.equal((await f.service.getJob('alice-token', job.id)).status, 'failed')
  assert.equal(f.outputs.size, 0)
  assert.deepEqual(await f.service.balance('alice-token'), { available: 10, reserved: 0 })
})
