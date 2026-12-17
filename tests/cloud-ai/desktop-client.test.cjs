'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createCloudAiClient } = require('../../electron/cloudAiClient.ts')
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture, wav, deferred, completedExecution } = require('./fixtures.cjs')

async function harness(overrides = {}) {
  const f = await fixture()
  await f.purchase()
  const sample = wav()
  const handler = createCloudHandler({ enabled: true, service: f.service })
  const calls = []
  let sequence = 0
  const request = async ({ path, method, headers, body }) => {
    calls.push({ path, method, headers, body })
    const reply = await handler({ path, httpMethod: method, headers, body })
    return new Response(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body,
      { status: reply.statusCode, headers: reply.headers })
  }
  const state = { token: 'alice-token', expiresAt: Date.now() + 60_000 }
  const ports = {
    enabled: true,
    session: () => state,
    async authorizeReference(_session, sha256) {
      const { referenceId, consentId } = await f.request(String(++sequence))
      f.references.delete(referenceId)
      return { referenceId, consentId, sha256, expiresAt: Date.now() + 60_000 }
    },
    async stageReference(_session, grant, bytes) {
      assert.equal(createHash('sha256').update(bytes).digest('hex'), grant.sha256)
      f.references.set(grant.referenceId, { owner: 'alice', wav: Buffer.from(bytes) })
    },
    async releaseUnclaimed(_session, grant) {
      await f.repository.transaction(state => {
        if (state.references.has(grant.referenceId)) return
        state.consents.delete(grant.consentId)
        f.references.delete(grant.referenceId)
      })
    },
    request,
  }
  const client = createCloudAiClient({ ...ports, ...overrides })
  return { f, calls, request, ports, state, client,
    input: { consent: true, audioWav: sample, text: 'Hello there.', refText: 'My sample.' } }
}

test('disabled, expired, missing consent and malformed or oversized WAVs do not reach any port', async () => {
  const { input } = await harness()
  const forbidden = () => assert.fail('Unexpected authorization, media or network call')
  const make = (enabled, expiresAt) => createCloudAiClient({
    enabled, session: () => ({ token: 'alice-token', expiresAt }),
    authorizeReference: forbidden, stageReference: forbidden, releaseUnclaimed: forbidden, request: forbidden,
  })
  const future = Date.now() + 60_000
  await assert.rejects(make(undefined, future).submit(input), { code: 'cloud_unavailable' })
  await assert.rejects(make(true, 0).submit(input), { code: 'unauthenticated' })
  const client = make(true, future)
  await assert.rejects(client.submit({ ...input, consent: 'yes' }), { code: 'cloud_consent_required' })
  const badRate = wav()
  badRate.writeUInt32LE(16000, 24)
  for (const audioWav of [wav(799), wav(7001), Buffer.alloc(1024 * 1024 + 2), badRate, wav().subarray(0, 100)]) {
    await assert.rejects(client.submit({ ...input, audioWav }), { code: 'invalid_audio' })
  }
  await assert.rejects(client.submit({ ...input, refText: 'x'.repeat(301) }), { code: 'invalid_request' })
})

test('grant must match the audio digest and the account session cannot change before upload', async () => {
  const { ports, state, input, f } = await harness()
  for (const mode of ['mismatch', 'session_changed', 'expired']) {
    state.token = 'alice-token'
    const client = createCloudAiClient({
      ...ports,
      async authorizeReference(session, digest) {
        const grant = await ports.authorizeReference(session, digest)
        if (mode === 'mismatch') grant.sha256 = '0'.repeat(64)
        if (mode === 'session_changed') state.token = 'bob-token'
        if (mode === 'expired') grant.expiresAt = 0
        return grant
      },
      stageReference: () => assert.fail('Audio should not be uploaded'),
    })
    await assert.rejects(client.submit(input), { code: mode === 'session_changed' ? 'unauthenticated' : 'verified_permission_required' })
    assert.equal(f.repository.snapshot().consents.size, 0)
  }
})

test('existing authenticated contract holds and captures once, with private output and reference cleanup', async () => {
  const { client, input, state, calls, f } = await harness()
  const job = await client.submit(input)
  assert.deepEqual(job, { id: job.id, status: 'queued', reservedCredits: 1, chargedCredits: 0 })
  assert.deepEqual(await client.balance(), { available: 9, reserved: 1 })
  const submitted = JSON.parse(calls[0].body)
  assert.deepEqual(Object.keys(submitted).sort(), ['consentId', 'idempotencyKey', 'refText', 'referenceId', 'text'])
  assert.equal(calls[0].headers.authorization, 'Bearer alice-token')
  await f.service.runJob(job.id)
  assert.equal((await client.status(job.id)).chargedCredits, 1)
  assert.deepEqual(await client.audio(job.id), wav())
  assert.equal(f.references.size, 0)
  state.token = 'bob-token'
  await assert.rejects(client.audio(job.id), { status: 404 })
  await assert.rejects(client.cancel(job.id), { status: 404 })
  state.token = 'alice-token'
  assert.equal((await client.cancel(job.id)).status, 'succeeded')
  assert.deepEqual(await client.balance(), { available: 9, reserved: 0 })
  f.advance(900_001)
  await f.service.sweep()
  assert.equal(f.outputs.size, 0)
})

test('cancellation releases the hold once and suppresses late output', async () => {
  const { client, input, f } = await harness()
  const entered = deferred(), finish = deferred()
  f.provider.generate = async request => {
    entered.resolve()
    await finish.promise
    return completedExecution(request)
  }
  const job = await client.submit(input)
  const run = f.service.runJob(job.id)
  await entered.promise
  assert.equal((await client.cancel(job.id)).status, 'cancelled')
  await client.cancel(job.id)
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  finish.resolve()
  await run
  await assert.rejects(client.audio(job.id), { status: 410 })
  assert.deepEqual(f.repository.snapshot().ledger.map(entry => entry.kind), ['purchase', 'reserve', 'release'])
  assert.equal(f.outputs.size, 0)
})

test('failed upload or server-side consent rejection releases only unclaimed media', async () => {
  const { ports, input, f } = await harness()
  const failed = createCloudAiClient({
    ...ports,
    async stageReference(...args) {
      await ports.stageReference(...args)
      throw new Error('private storage details')
    },
  })
  await assert.rejects(failed.submit(input), { code: 'cloud_unavailable' })
  assert.equal(f.references.size, 0)
  const revoked = createCloudAiClient({
    ...ports,
    async stageReference(session, grant, audio, signal) {
      await ports.stageReference(session, grant, audio, signal)
      await f.repository.transaction(state => { state.consents.get(grant.consentId).status = 'revoked' })
    },
  })
  await assert.rejects(revoked.submit(input), { status: 403 })
  assert.equal(f.references.size, 0)
  assert.equal(f.repository.snapshot().jobs.size, 0)
})

test('lost response reuses the same key, and unresolved admission blocks a new submission', async () => {
  const { ports, input, request, calls, f } = await harness()
  let remainingFailures = 1
  const client = createCloudAiClient({
    ...ports,
    async request(args) {
      const response = await request(args)
      if (args.method === 'POST' && remainingFailures-- > 0) throw new Error('private response details')
      return response
    },
  })
  const job = await client.submit(input)
  assert.equal(calls[0].body, calls[1].body)
  assert.equal(f.repository.snapshot().jobs.size, 1)
  await client.cancel(job.id)
  remainingFailures = 2
  await assert.rejects(client.submit(input), { code: 'submission_unconfirmed' })
  const submitted = calls.filter(call => call.method === 'POST')
  assert.equal(submitted.at(-1).body, submitted.at(-2).body)
  assert.equal(f.references.size, 1)
  await assert.rejects(client.submit(input), { code: 'submission_unconfirmed' })
  assert.equal(f.repository.snapshot().jobs.size, 2)
  f.advance(300_001)
  await f.service.sweep()
  assert.equal(f.references.size, 0)
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
})

test('rejects a malformed output and bounds streamed and declared response sizes', async () => {
  const { ports } = await harness()
  const headerTooLarge = new Response('{}', {
    headers: { 'Content-Type': 'application/json', 'Content-Length': '4097' },
  })
  const tooMuchJson = new Response('x'.repeat(4097), { headers: { 'Content-Type': 'application/json' } })
  for (const response of [headerTooLarge, tooMuchJson]) {
    const client = createCloudAiClient({ ...ports, request: async () => response })
    await assert.rejects(client.balance(), { code: 'invalid_response' })
  }
  const client = createCloudAiClient({ ...ports, request: async () => new Response(wav().subarray(0, 50), {
    headers: { 'Content-Type': 'audio/wav' },
  }) })
  await assert.rejects(client.audio('job-1'), { code: 'invalid_audio' })
})
