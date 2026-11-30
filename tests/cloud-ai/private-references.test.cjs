'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { requestDigest } = require('../../netlify/lib/cloud-ai/references.cjs')
const { createPrivateReferenceStore } = require('./private-reference-store.cjs')
const { fixture, wav, deferred, completedExecution } = require('./fixtures.cjs')

async function harness({ storageOptions, policy } = {}) {
  const f = await fixture({ policy })
  await f.purchase()
  const storage = createPrivateReferenceStore(storageOptions)
  const start = () => createCloudService({ ...f.dependencies, referenceStorage: storage })
  const service = start()
  const audio = wav()
  audio.writeInt16LE(1234, 44)
  const sha256 = createHash('sha256').update(audio).digest('hex')
  const request = { idempotencyKey: 'one-request', consentId: 'consent-one', text: 'Synthetic target.', refText: 'Synthetic reference.' }
  const proof = { consentId: request.consentId, sha256, requestDigest: requestDigest(request) }
  const approve = (changes = {}) => f.repository.transaction(s => s.consents.set(proof.consentId, {
    owner: 'alice', referenceSha256: sha256, requestDigest: proof.requestDigest,
    status: 'verified', scope: 'voice-cloning', evidenceId: 'synthetic-evidence',
    expiresAt: f.now() + 60_000, ...changes,
  }))
  const grant = async () => { await approve(); return service.authorizeReference('alice-token', proof) }
  const submit = (target, changes = {}) => service.createJob('alice-token', { ...request, referenceId: target.referenceId, ...changes })
  return { ...f, service, start, storage, audio, proof, approve, grant, submit }
}

test('a private result with a mismatched storage hash is cleaned up and never captured', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const job = await h.submit(grant)
  const store = h.media.putOutput
  h.media.putOutput = async (...args) => ({ ...await store(...args), sha256: '0'.repeat(64) })
  await h.service.runJob(job.id)
  assert.equal((await h.service.getJob('alice-token', job.id)).status, 'failed')
  assert.equal(h.outputs.size, 0)
  assert.deepEqual(await h.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('loss of the backend after a closed output write leaves cleanup, no capture or rerun', async () => {
  const h = await harness({ policy: { storageTimeoutMs: 100 } })
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const job = await h.submit(grant)
  const { memoryPort } = require('../../netlify/lib/cloud-ai/memory-port.cjs')
  const port = memoryPort(h.repository)
  const interrupted = createCloudService({ ...h.dependencies, referenceStorage: h.storage,
    repository:{ ...port, async settle(){throw Error('backend unavailable after write')} } })
  await assert.rejects(interrupted.runJob(job.id), /backend unavailable after write/)
  assert.equal(h.outputs.size,1)
  assert.equal(h.repository.snapshot().jobs.get(job.id).writeState,'closed')
  assert.equal(h.repository.snapshot().ledger.filter(entry=>entry.kind==='capture').length,0)
  h.advance(101)
  const restarted=h.start()
  await restarted.sweep()
  await restarted.runJob(job.id)
  assert.equal(h.calls.length,1)
  assert.equal(h.outputs.size,0)
  assert.equal(h.repository.snapshot().ledger.filter(entry=>entry.kind==='capture').length,0)
  assert.equal(h.repository.snapshot().ledger.filter(entry=>entry.kind==='release').length,1)
})

test('authenticated upload grants require trusted consent for the account, WAV and exact request', async () => {
  const h = await harness()
  const handler = createCloudHandler({ service: h.service, enabled: true })
  const call = (path, body, token = 'alice-token', binary = false) => handler({
    httpMethod: 'POST', path, headers: { authorization: `Bearer ${token}` },
    body: binary ? body : JSON.stringify(body), isBase64Encoded: binary,
  })
  assert.equal((await call('/cloud-ai/references', h.proof, 'forged-token')).statusCode, 401)
  assert.equal((await call('/cloud-ai/references', { ...h.proof, consent: true })).statusCode, 403)
  for (const changes of [{ status: 'revoked' }, { expiresAt: h.now() }, { evidenceId: '' }, { requestDigest: undefined }]) {
    await h.approve(changes)
    assert.equal((await call('/cloud-ai/references', h.proof)).statusCode, 403)
  }
  await h.approve()
  assert.equal((await call('/cloud-ai/references', h.proof, 'bob-token')).statusCode, 403)
  assert.equal((await call('/cloud-ai/references', { ...h.proof, sha256: '1'.repeat(64) })).statusCode, 403)
  assert.equal((await call('/cloud-ai/references', { ...h.proof, requestDigest: '1'.repeat(64) })).statusCode, 403)
  const first = await call('/cloud-ai/references', h.proof)
  assert.equal(first.statusCode, 200)
  const grant = JSON.parse(first.body)
  assert.deepEqual(JSON.parse((await call('/cloud-ai/references', h.proof)).body), grant)
  const path = `/cloud-ai/references/${grant.referenceId}`
  assert.equal((await call(path, 'a!==', 'alice-token', true)).statusCode, 400)
  assert.equal((await call(path, 'a'.repeat(1_400_000), 'alice-token', true)).statusCode, 413)
  assert.equal((await call(path, h.audio.toString('base64'), 'bob-token', true)).statusCode, 400)
  assert.equal((await call(path, wav().toString('base64'), 'alice-token', true)).statusCode, 400)
  assert.equal(h.storage.objects.size, 0)
  assert.equal((await call(path, h.audio.toString('base64'), 'alice-token', true)).statusCode, 200)
  assert.notDeepEqual([...h.storage.objects.values()][0].sealed, h.audio)
  await assert.rejects(h.submit(grant, { text: 'Unapproved text.' }), { code: 'verified_permission_required' })
  await assert.rejects(h.submit(grant, { refText: 'Unapproved transcript.' }), { code: 'verified_permission_required' })
  assert.deepEqual(await h.service.balance('alice-token'), { available: 10, reserved: 0 })
})

test('one reference and request produce one capture, with exact execution access and no early deletion', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const [job, duplicate] = await Promise.all([h.submit(grant), h.submit(grant)])
  assert.equal(job.id, duplicate.id)
  await assert.rejects(h.submit(grant, { idempotencyKey: 'different-request' }), { code: 'reference_already_used' })
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  assert.equal(h.storage.objects.size, 1)
  const started = deferred(), done = deferred()
  h.provider.generate = async request => {
    const access = { ...request, sha256: request.referenceSha256 }
    await assert.rejects(h.service.readReferenceForExecution({ ...access, executionId: 'incorrect' }), { code: 'verified_permission_required' })
    assert.deepEqual(await h.service.readReferenceForExecution(access), h.audio)
    started.resolve()
    await done.promise
    return completedExecution(request)
  }
  const running = h.service.runJob(job.id)
  await started.promise
  await h.start().runJob(job.id)
  done.resolve()
  await running
  assert.equal((await h.submit(grant)).status, 'succeeded')
  assert.deepEqual(await h.service.balance('alice-token'), { available: 9, reserved: 0 })
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'capture'])
  assert.equal(h.storage.objects.size, 0)
})

test('timed-out PUT cannot land after a restarted sweep confirms permanent fence and deletion', async () => {
  const started = deferred(), unblock = deferred(), finished = deferred()
  const h = await harness({ policy: { storageTimeoutMs: 20 }, storageOptions: { async beforePut() {
    started.resolve()
    await unblock.promise
  } } })
  const put = h.storage.put
  h.storage.put = (...args) => put(...args).finally(() => finished.resolve())
  const grant = await h.grant()
  const pending = h.service.stageReference('alice-token', grant.referenceId, h.audio)
  await started.promise
  await assert.rejects(pending, { code: 'storage_timeout' })
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'deleted')
  unblock.resolve()
  await finished.promise
  assert.equal(h.storage.objects.size, 0)
  await assert.rejects(h.submit(grant), { code: 'invalid_reference' })
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase'])
})

test('restart reconciles a committed orphan PUT after an uncertain database acknowledgement and delete failure', async () => {
  let deletes = 0
  const h = await harness({ policy: { referenceTtlMs: 100 }, storageOptions: {
    async beforeDelete() { if (++deletes === 1) throw Error('synthetic storage outage') },
  } })
  const grant = await h.grant()
  const stage = h.repository.transaction
  let writes = 0
  h.repository.transaction = fn => {
    // Allow the write intent to commit, then lose the database until restart.
    if (++writes > 1) return Promise.reject(Error('synthetic database outage'))
    return stage(fn)
  }
  const crashed = h.start()
  await assert.rejects(crashed.stageReference('alice-token', grant.referenceId, h.audio), { code: 'storage_unavailable' })
  h.repository.transaction = stage
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'writing')
  assert.equal(h.storage.objects.size, 1)
  h.advance(101)
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  assert.equal(h.storage.objects.size, 1)
  h.advance(60_000)
  await Promise.all([h.start().sweep(), h.start().sweep()])
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'deleted')
  assert.equal(h.storage.objects.size, 0)
  assert.equal(deletes, 2)
})

test('cancel and revocation preserve occupied media until provider termination, with one release', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const job = await h.submit(grant), started = deferred(), done = deferred()
  h.provider.generate = async request => {
    started.resolve()
    await done.promise
    return completedExecution(request)
  }
  const running = h.service.runJob(job.id)
  await started.promise
  await h.approve({ status: 'revoked' })
  const restarted = h.start()
  await Promise.all([restarted.cancelJob('alice-token', job.id), restarted.cancelJob('alice-token', job.id)])
  await restarted.sweep()
  assert.equal(h.storage.objects.size, 1)
  assert.equal(h.repository.snapshot().jobs.get(job.id).providerState, 'occupied')
  done.resolve()
  await running
  await restarted.sweep()
  assert.equal(h.storage.objects.size, 0)
  assert.equal((await h.submit(grant)).status, 'cancelled')
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'release'])
})

test('release racing admission has one winner, and a queued expiry releases exactly one hold', async () => {
  const h = await harness({ policy: { referenceTtlMs: 100 } })
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const restarted = h.start()
  const [admission] = await Promise.allSettled([
    h.submit(grant), restarted.releaseUnclaimed('alice-token', grant.referenceId),
  ])
  await restarted.sweep()
  if (admission.status === 'fulfilled') assert.equal(h.storage.objects.size, 1)
  else assert.equal(h.storage.objects.size, 0)
  h.advance(101)
  await Promise.all([h.start().sweep(), h.start().sweep()])
  assert.equal(h.storage.objects.size, 0)
  assert.deepEqual(await h.service.balance('alice-token'), { available: 10, reserved: 0 })
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind),
    admission.status === 'fulfilled' ? ['purchase', 'reserve', 'release'] : ['purchase'])
  assert.equal(h.calls.length, 0)
})

test('a mismatched or uncertain fence cannot authorize deletion or clear cleanup intent', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const fence = h.storage.fence
  h.storage.fence = async () => ({ writeId: 'another-write', permanent: true, durable: true })
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  await h.start().sweep()
  assert.equal(h.storage.objects.size, 1)
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  h.advance(60_000)
  h.storage.fence = fence
  await h.start().sweep()
  assert.equal(h.storage.objects.size, 0)
})

test('a terminal failed execution removes the claimed reference without charging', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  h.provider.generate = async request => completedExecution(request, Buffer.from('invalid output'))
  const job = await h.submit(grant)
  await h.start().runJob(job.id)
  assert.equal((await h.submit(grant)).status, 'failed')
  assert.equal(h.storage.objects.size, 0)
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'release'])
})

test('an exact retry finds a job that commits and deletes its reference after the initial lookup', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const tx = h.repository.transaction
  const replayed = deferred(), resume = deferred()
  let first = true
  h.repository.transaction = async fn => {
    const value = await tx(fn)
    if (first) {
      first = false
      replayed.resolve()
      await resume.promise
    }
    return value
  }
  const retry = h.start().createJob('alice-token', { idempotencyKey: 'one-request', consentId: grant.consentId,
    referenceId: grant.referenceId, text: 'Synthetic target.', refText: 'Synthetic reference.' })
  await replayed.promise
  const original = await h.submit(grant)
  await h.service.runJob(original.id)
  assert.equal(h.storage.objects.size, 0)
  resume.resolve()
  assert.equal((await retry).id, original.id)
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'capture'])
})

test('a lost PUT response can be retried across service instances without allocating a new write', async () => {
  const h = await harness()
  const grant = await h.grant()
  const put = h.storage.put
  h.storage.put = async (...args) => {
    await put(...args)
    throw Error('synthetic lost storage response')
  }
  await assert.rejects(h.service.stageReference('alice-token', grant.referenceId, h.audio), { code: 'storage_unavailable' })
  const [ciphertext] = h.storage.objects.values()
  const restarted = h.start()
  assert.deepEqual(await restarted.authorizeReference('alice-token', h.proof), grant)
  h.storage.put = put
  await Promise.all([
    restarted.stageReference('alice-token', grant.referenceId, h.audio),
    h.start().stageReference('alice-token', grant.referenceId, h.audio),
  ])
  assert.equal(h.storage.objects.size, 1)
  assert.equal([...h.storage.objects.values()][0], ciphertext)
  const job = await h.submit(grant)
  await restarted.runJob(job.id)
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'capture'])
})

test('delete success without verified erasure leaves a tombstone and preserves unrelated audio', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const saved = { owner: 'bob', referenceId: 'saved', writeId: 'ed240e6b-063b-4416-8c4e-94a9fb186f52',
    objectKey: 'tmp/references/saved' }
  await h.storage.put(saved, h.audio)
  const remove = h.storage.delete
  h.storage.delete = async () => ({ absent: true })
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  assert.equal(h.storage.objects.size, 2)
  h.storage.delete = remove
  h.advance(60_000)
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'deleted')
  assert.deepEqual(await h.storage.read(saved), h.audio)
})

test('unverified erasure after deletion retries the same fence on restart', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const verify = h.storage.verifyErasure
  const fences = []
  const fence = h.storage.fence
  h.storage.fence = async (...args) => {
    const receipt = await fence(...args)
    fences.push(receipt.fenceId)
    return receipt
  }
  h.storage.verifyErasure = async (...args) => ({ ...await verify(...args), pendingUploads: 1 })
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  await h.start().sweep()
  assert.equal(h.storage.objects.size, 0)
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  h.advance(60_000)
  h.storage.verifyErasure = async (...args) => ({ ...await verify(...args), owner: 'bob' })
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  h.advance(60_000)
  h.storage.verifyErasure = verify
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'deleted')
  assert.equal(fences.length, 3)
  assert.equal(new Set(fences).size, 1)
})

test('deletion acknowledgement lost after erasure is retried without changing a completed charge', async () => {
  const h = await harness()
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  const job = await h.submit(grant)
  const tx = h.repository.transaction
  const verify = h.storage.verifyErasure
  h.storage.verifyErasure = async (...args) => {
    const result = await verify(...args)
    h.repository.transaction = () => Promise.reject(Error('synthetic database outage'))
    return result
  }
  await h.service.runJob(job.id)
  assert.equal(h.storage.objects.size, 0)
  assert.equal(h.repository.snapshot().jobs.get(job.id).cleanup.referencePending, true)
  h.repository.transaction = tx
  h.storage.verifyErasure = verify
  await h.start().sweep()
  assert.equal(h.repository.snapshot().jobs.get(job.id).cleanup.referencePending, false)
  assert.deepEqual(h.repository.snapshot().ledger.map(e => e.kind), ['purchase', 'reserve', 'capture'])
})

test('late erasure evidence after a timeout cannot acknowledge cleanup', async () => {
  const h = await harness({ policy: { storageTimeoutMs: 30 } })
  const grant = await h.grant()
  await h.service.stageReference('alice-token', grant.referenceId, h.audio)
  await h.service.releaseUnclaimed('alice-token', grant.referenceId)
  const verify = h.storage.verifyErasure
  const entered = deferred(), resume = deferred(), finished = deferred()
  h.storage.verifyErasure = async (...args) => {
    entered.resolve()
    await resume.promise
    const proof = await verify(...args)
    finished.resolve()
    return proof
  }
  const interrupted = h.start().sweep()
  await entered.promise
  await interrupted
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  resume.resolve()
  await finished.promise
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'retired')
  h.storage.verifyErasure = verify
  h.advance(60_000)
  await h.start().sweep()
  assert.equal(h.repository.snapshot().uploads.get(grant.referenceId).state, 'deleted')
})
