import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { RequestListener } from 'node:http'
import { createServer } from 'node:https'
import { test, type TestContext } from 'node:test'
import { CLOUD_AI_DOCUMENT, productionCloudAiBridge } from './cloudAiBridge.ts'
import { CloudDesktopError, createCloudAiClient, type CloudAccess, type CloudRequest } from './cloudAiClient.ts'
import { createCloudAiHttps } from './cloudAiHttps.ts'
import { registerProductionCloudAiIpc } from './cloudAiIpc.ts'
import type { CloudRecovery, RecoveryEntry } from './cloudAiRecovery.ts'

const consentId = 'consent-id'
const referenceId = 'reference-id'
const jobId = 'job-id'
const definiteTime = Date.now()
const access: CloudAccess = {
  account: 'main-test-account', token: 'fake-access-secret', expiresAt: definiteTime + 300_000,
  signal: new AbortController().signal,
}
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }

function json(body: unknown, status = 200, retryAfter?: string) {
  return Response.json(body, { status, headers: { ...headers, ...(retryAfter && { 'Retry-After': retryAfter }) } })
}

function wav() {
  const bytes = Buffer.alloc(44 + 48000)
  bytes.write('RIFF')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(24000, 24)
  bytes.writeUInt32LE(48000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  return bytes
}

const input = { consentId, audioWav: wav(), text: 'Synthetic prompt.', refText: 'Synthetic transcript.' }
function job(status = 'starting') {
  return {
    id: jobId, status, createdAt: definiteTime, updatedAt: definiteTime,
    reservedCredits: status === 'starting' ? 1 : 0, chargedCredits: status === 'succeeded' ? 1 : 0,
  }
}

function fixture(request?: (args: CloudRequest) => Promise<Response>, refresh?: (previous: CloudAccess) => Promise<CloudAccess>) {
  const entries = new Map<string, RecoveryEntry>()
  const recovery: CloudRecovery = {
    read: async account => entries.get(account) ?? null,
    write: async (account, entry) => { entries.set(account, entry) },
    clear: async account => { entries.delete(account) },
  }
  const calls: Array<Pick<CloudRequest, 'path' | 'method' | 'body'>> = []
  const jobs = new Map<string, string>()
  let current = access
  let committedThenLost = false
  let firstResponseLost = false
  const defaultRequest = async ({ path, method, body, headers: sentHeaders }: CloudRequest) => {
    calls.push({ path, method, body })
    assert.ok(sentHeaders.authorization === 'Bearer ' + current.token)
    assert.ok(!path.includes(current.token))
    if (path === '/cloud-ai/balance') return json({ available: 10 - jobs.size, reserved: jobs.size ? 1 : 0 })
    if (path === '/cloud-ai/consents') {
      assert.deepEqual(JSON.parse(String(body)), { consentVersion: 'test-v1', speakerAttestation: true })
      return json({ consentId, expiresAt: definiteTime + 300_000, ignored: current.token })
    }
    if (path === '/cloud-ai/consents/' + consentId && method === 'DELETE') return json({ revoked: true })
    if (path === '/cloud-ai/references') {
      assert.deepEqual(JSON.parse(String(body)), {
        consentId, sha256: createHash('sha256').update(input.audioWav).digest('hex'),
        requestDigest: createHash('sha256').update(JSON.stringify([input.text, input.refText])).digest('hex'),
      })
      return json({ referenceId, uploadExpiresAt: definiteTime + 300_000 })
    }
    if (path === '/cloud-ai/references/' + referenceId && method === 'POST') {
      assert.equal(sentHeaders['Content-Type'], 'audio/wav')
      assert.deepEqual(body, input.audioWav)
      return json({ staged: true })
    }
    if (path === '/cloud-ai/references/' + referenceId && method === 'DELETE') return json({ released: true })
    if (path === '/cloud-ai/jobs' && method === 'POST') {
      const { idempotencyKey, ...fields } = JSON.parse(String(body))
      assert.match(idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      assert.deepEqual(fields, { referenceId, consentId, text: input.text, refText: input.refText })
      if (firstResponseLost) {
        firstResponseLost = false
        throw new Error('Synthetic network error')
      }
      if (jobs.has(idempotencyKey) && jobs.get(idempotencyKey) !== body) return json({ error: 'idempotency_conflict' }, 409)
      jobs.set(idempotencyKey, String(body))
      if (committedThenLost) {
        committedThenLost = false
        throw new Error('Synthetic lost admission response')
      }
      return json(job(), 200, '3')
    }
    if (path.startsWith('/cloud-ai/jobs?idempotencyKey=')) {
      return jobs.has(path.split('=')[1]) ? json(job(), 200, '3') : json({ error: 'job_not_found' }, 404)
    }
    if (path === '/cloud-ai/jobs/' + jobId) return method === 'DELETE' ? json(job('cancelled')) : json(job('succeeded'))
    if (path === '/cloud-ai/jobs/' + jobId + '/audio') {
      const audio = input.audioWav
      return new Response(new Uint8Array(audio), { headers: { ...headers,
        'Content-Type': 'audio/wav', 'Content-Length': String(audio.length) } })
    }
    if (path === '/cloud-ai/account/data') return json({ requestId: 'deletion-id', state: 'requested', retained: ['ledger'] }, 202)
    assert.fail('Unexpected test route')
  }
  const start = (override = request ?? defaultRequest) => createCloudAiClient({
    contract: 'v1.5', enabled: true, consentVersion: 'test-v1',
    session: async () => current, refresh: refresh ?? (async () => { throw new Error('Unexpected refresh') }),
    request: override, recovery, invalidate: () => {},
  })
  return { start, calls, jobs, entries, request: defaultRequest,
    switchAccount: (next: CloudAccess) => { current = next },
    loseCommitted: () => { committedThenLost = true },
    loseUncommitted: () => { firstResponseLost = true } }
}

test('contract lifecycle validates the grant and upload, polls, returns owned audio and accepts 202 deletion', async () => {
  const f = fixture()
  const client = f.start()
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  assert.deepEqual(await client.consent(), { consentId, expiresAt: definiteTime + 300_000 })
  const submitted = await client.submit(input)
  assert.equal(submitted.retryAfterMs, 3000)
  assert.equal(submitted.id, jobId)
  assert.deepEqual(f.entries.get(access.account), { jobId })
  assert.equal((await client.status(jobId)).status, 'succeeded')
  f.switchAccount({ ...access, account: 'other-account' })
  await assert.rejects(client.audio(jobId), { code: 'job_not_found' })
  f.switchAccount(access)
  assert.deepEqual(await client.audio(jobId), new Uint8Array(input.audioWav))
  await client.revokeConsent(consentId)
  assert.deepEqual(await client.deleteAccountData(), { requestId: 'deletion-id', state: 'requested', retained: ['ledger'] })
  assert.deepEqual(await client.recover(), { state: 'none' })
})

test('admission lost after commit is recovered by the account-scoped idempotency lookup', async () => {
  const f = fixture()
  f.loseCommitted()
  assert.equal((await f.start().submit(input)).id, jobId)
  assert.equal(f.jobs.size, 1)
  assert.equal(f.calls.filter(call => call.path === '/cloud-ai/jobs').length, 1)
  assert.ok(f.calls.at(-1)?.path.startsWith('/cloud-ai/jobs?idempotencyKey='))
})

test('an unconfirmed request reuses the exact stored body and key without uploading again', async () => {
  const f = fixture()
  f.loseUncommitted()
  await assert.rejects(f.start().submit(input), { code: 'submission_unconfirmed' })
  const client = f.start()
  assert.deepEqual(await client.recover(), { state: 'submission_unconfirmed' })
  const retried = await client.recover(true)
  assert.equal(retried.state === 'job' && retried.job.id, jobId)
  const admissions = f.calls.filter(call => call.path === '/cloud-ai/jobs')
  assert.equal(admissions.length, 2)
  assert.equal(admissions[1].body, admissions[0].body)
  assert.equal(f.calls.filter(call => call.path.endsWith(referenceId)).length, 1)
  assert.equal(f.jobs.size, 1)
  assert.equal((await client.cancel(jobId)).status, 'cancelled')
  assert.deepEqual(await client.recover(), { state: 'none' })
})

test('auth loss after a committed admission preserves the journal and prevents a second submission', async () => {
  const f = fixture()
  f.loseCommitted()
  const client = f.start(args => args.path.includes('?idempotencyKey=')
    ? Promise.resolve(json({ error: 'unauthenticated' }, 401)) : f.request(args))
  await assert.rejects(client.submit(input), { code: 'unauthenticated' })
  assert.ok(f.entries.get(access.account)?.body)
  const next = f.start()
  await assert.rejects(next.submit(input), { code: 'cloud_recovery_required' })
  assert.equal((await next.recover()).state, 'job')
  assert.equal(f.jobs.size, 1)
  assert.equal(f.calls.filter(call => call.method === 'POST' && call.path === '/cloud-ai/jobs').length, 1)
})

test('admission 401 preserves the original body so the same account can reconcile it', async () => {
  const f = fixture()
  const client = f.start(args => args.path === '/cloud-ai/jobs'
    ? Promise.resolve(json({ error: 'unauthenticated' }, 401)) : f.request(args))
  await assert.rejects(client.submit(input), { code: 'unauthenticated' })
  assert.ok(f.entries.get(access.account)?.body)
  assert.equal((await f.start().recover()).state, 'submission_unconfirmed')
})

test('a timed-out cancellation is replayed by poll and refresh after Retry-After', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: definiteTime })
  const f = fixture()
  f.entries.set(access.account, { jobId })
  let attempts = 0
  const request = async ({ method, path }: CloudRequest) => {
    assert.equal(method, 'DELETE')
    assert.equal(path, '/cloud-ai/jobs/' + jobId)
    attempts += 1
    if (attempts === 1) throw new CloudDesktopError('cloud_timeout')
    if (attempts === 2) return json({ error: 'rate_limited' }, 429, '5')
    if (attempts === 3) return json(job(), 200, '4')
    return json(job('cancelled'))
  }
  const client = f.start(request)
  await assert.rejects(client.cancel(jobId), { code: 'cloud_timeout' })
  assert.deepEqual(f.entries.get(access.account), { jobId, cancelPending: true })
  await assert.rejects(client.status(jobId), { code: 'rate_limited', retryAfterMs: 5000 })
  const reopened = f.start(request)
  t.mock.timers.tick(1000)
  await assert.rejects(reopened.recover(), { code: 'rate_limited', retryAfterMs: 4000 })
  assert.equal(attempts, 2)
  t.mock.timers.tick(4000)
  assert.equal((await reopened.recover()).state, 'job')
  await assert.rejects(client.status(jobId), { code: 'rate_limited', retryAfterMs: 4000 })
  t.mock.timers.tick(4000)
  assert.equal((await client.status(jobId)).status, 'cancelled')
  assert.equal(attempts, 4)
  assert.equal(f.entries.size, 0)
})

for (const code of ['not_found', 'job_not_found']) {
  test('job status maps ' + code + ' to job_not_found and removes the owned journal', async () => {
    const f = fixture(async () => json({ error: code }, 404))
    f.entries.set(access.account, { jobId })
    await assert.rejects(f.start().status(jobId), { code: 'job_not_found', status: 404 })
    assert.equal(f.entries.size, 0)
  })
}

test('429 during admission lookup preserves the request and returns the retry delay', async () => {
  const f = fixture()
  f.loseCommitted()
  const client = f.start(args => args.path.includes('?idempotencyKey=')
    ? Promise.resolve(json({ error: 'rate_limited' }, 429, '7')) : f.request(args))
  const backoff = { code: 'submission_unconfirmed', status: 429, retryAfterMs: 7000 }
  await assert.rejects(client.submit(input), backoff)
  const journaled = f.entries.get(access.account)
  assert.ok(journaled?.body)
  await assert.rejects(client.recover(), backoff)
  await assert.rejects(client.recover(true), backoff)
  assert.equal(f.entries.get(access.account), journaled)
  assert.equal(f.calls.filter(call => call.path === '/cloud-ai/jobs').length, 1)
  assert.equal((await f.start().recover()).state, 'job')
})

for (const [status, code] of [
  [401, 'unauthenticated'], [402, 'insufficient_credits'], [409, 'idempotency_conflict'],
  [410, 'output_unavailable'], [413, 'body_too_large'], [429, 'rate_limited'],
] as const) {
  test('contract maps HTTP ' + status + ' to ' + code, async () => {
    const client = fixture(async () => json({ error: code }, status, '21')).start()
    await assert.rejects(client.balance(), { code, status, ...(status === 429 && { retryAfterMs: 21_000 }) })
  })
}

test('a received 401 token_expired refreshes exactly once and retries with the rotated access token', async () => {
  let requests = 0
  let refreshes = 0
  const rotated = { ...access, token: 'rotated-test-token' }
  const f = fixture(async args => {
    assert.ok(args.headers.authorization === 'Bearer ' + (requests++ === 0 ? access.token : rotated.token))
    return json({ error: 'token_expired' }, 401)
  }, async previous => {
    assert.equal(previous, access)
    refreshes += 1
    return rotated
  })
  await assert.rejects(f.start().balance(), { code: 'token_expired', status: 401 })
  assert.equal(requests, 2)
  assert.equal(refreshes, 1)
})

test('definitive 402 releases the unclaimed reference and clears its journal', async () => {
  const f = fixture()
  const client = f.start()
  f.loseUncommitted()
  await assert.rejects(client.submit(input), { code: 'submission_unconfirmed' })
  const request = async ({ path, method }: CloudRequest) => {
    if (method === 'GET') return json({ error: 'job_not_found' }, 404)
    if (method === 'POST') return json({ error: 'insufficient_credits' }, 402)
    assert.equal(path, '/cloud-ai/references/' + referenceId)
    return json({ released: true })
  }
  await assert.rejects(f.start(request).recover(true), { code: 'insufficient_credits', status: 402 })
  assert.equal(f.entries.size, 0)
})

test('strict audio transport requires exact MIME and Content-Length', async () => {
  const f = fixture()
  f.entries.set(access.account, { jobId })
  const invalidHeaders: Record<string, string>[] = [
    { 'Content-Type': 'audio/wav; charset=binary', 'Content-Length': String(input.audioWav.length) },
    { 'Content-Type': 'audio/wav' },
    { 'Content-Type': 'audio/wav', 'Content-Length': '100' },
  ]
  for (const invalid of invalidHeaders) {
    const client = f.start(async () => new Response(new Uint8Array(input.audioWav),
      { headers: { ...headers, ...invalid } }))
    await assert.rejects(client.audio(jobId), { code: 'invalid_response', status: 200 })
  }
})

test('production IPC exposes eight channels and redacts injected access tokens and provider errors', async t => {
  const log = t.mock.method(console, 'log')
  const error = t.mock.method(console, 'error')
  const warn = t.mock.method(console, 'warn')
  const f = fixture(async () => { throw new Error(access.token) })
  const frame = { url: CLOUD_AI_DOCUMENT }
  const sender = { mainFrame: frame }
  const handlers = new Map<string, (event: { sender: typeof sender; senderFrame: typeof frame | null },
    ...args: unknown[]) => Promise<unknown>>()
  let resets = 0
  let cancellations = 0
  registerProductionCloudAiIpc((channel, handler) => { handlers.set(channel, handler) }, {
    expectedDocument: CLOUD_AI_DOCUMENT, getSender: () => sender, client: f.start(),
    session: async () => access, signIn: async () => {}, signOut: async () => {},
    cancelSignIn: () => { cancellations += 1 }, resetSavedSignIn: async () => { resets += 1 },
    consentVersion: 'preview', consentText: 'Consent fixture.', pickReference: async () => ({ name: 'fixture.wav', bytes: wav() }),
  })
  assert.deepEqual([...handlers.keys()], ['sign-in', 'sign-out', 'status', 'balance', 'consent', 'submit', 'cancel', 'audio']
    .map(channel => 'cloud-ai:' + channel))
  const bridge = productionCloudAiBridge((channel, ...args) => handlers.get(channel)!({ sender, senderFrame: frame }, ...args))
  assert.ok(!('invoke' in bridge) && !('token' in bridge))
  const status = await bridge.status({ action: 'session' })
  assert.deepEqual(status, { ok: true, value: { signedIn: true, consentText: 'Consent fixture.', consentVersion: 'preview' } })
  assert.deepEqual(await bridge.pickReference(), { ok: true, value: { name: 'fixture.wav' } })
  assert.deepEqual(await bridge.balance(), { ok: false, error: 'cloud_unavailable' })
  assert.deepEqual(await handlers.get('cloud-ai:status')!({ sender, senderFrame: null }, { action: 'session' }),
    { ok: false, error: 'unauthorized_sender' })
  assert.deepEqual(await handlers.get('cloud-ai:status')!({ sender, senderFrame: frame }, { action: 'session', token: 'injected' }),
    { ok: false, error: 'invalid_request' })
  assert.deepEqual(await handlers.get('cloud-ai:sign-in')!({ sender, senderFrame: frame },
    { action: 'resetSavedSignIn', account: 'injected' }), { ok: false, error: 'invalid_request' })
  assert.equal(resets, 0)
  assert.deepEqual(await bridge.resetSavedSignIn(), { ok: true, value: null })
  assert.deepEqual(await bridge.cancelSignIn(), { ok: true, value: null })
  assert.equal(resets, 1)
  assert.equal(cancellations, 1)
  assert.equal(log.mock.callCount() + error.mock.callCount() + warn.mock.callCount(), 0)
})

async function loopbackTls(t: TestContext, listener: RequestListener) {
  const fixtures = new URL('../tests/cloud-ai/tls-fixtures/', import.meta.url)
  const [key, cert] = await Promise.all([
    readFile(new URL('localhost-key.pem', fixtures)), readFile(new URL('localhost-cert.pem', fixtures)),
  ])
  const server = createServer({ key, cert }, listener)
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { origin: 'https://127.0.0.1:' + address.port, ca: cert.toString() }
}

test('production HTTPS pins the CA and refuses a redirect without contacting the target', async t => {
  const routes: string[] = []
  const { origin, ca } = await loopbackTls(t, (req, res) => {
    routes.push(req.url ?? '')
    res.writeHead(307, { Location: '/never-followed' }).end()
  })
  await assert.rejects(fixture(createCloudAiHttps(origin)).start().balance(), { code: 'cloud_unavailable' })
  await assert.rejects(fixture(createCloudAiHttps(origin, ca)).start().balance(),
    { code: 'cloud_unavailable', status: 307 })
  assert.deepEqual(routes, ['/cloud-ai/balance'])
})

test('desktop Cloud client sends GET, POST and DELETE over TLS without browser headers or OPTIONS', async t => {
  const backend = fixture()
  const received: Array<{ method: string; path: string; headerNames: string[] }> = []
  const forbidden = /^(?:origin$|referer$|sec-fetch-)/i
  const { origin, ca } = await loopbackTls(t, async (req, res) => {
    const method = req.method ?? ''
    const path = req.url ?? ''
    const headerNames = req.rawHeaders.filter((_value, index) => index % 2 === 0)
    received.push({ method, path, headerNames })
    if (method === 'OPTIONS' || headerNames.some(name => forbidden.test(name))) {
      res.writeHead(403, { ...headers, 'Content-Type': 'application/json' }).end('{"error":"cloud_access_denied"}')
      return
    }
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const contentType = req.headers['content-type']
      const reply = await backend.request({
        method: method as CloudRequest['method'], path, signal: access.signal,
        headers: { authorization: req.headers.authorization ?? '', 'Content-Type': contentType },
        body: method !== 'POST' ? undefined : contentType === 'audio/wav' ? bytes : bytes.toString('utf8'),
      })
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(Buffer.from(await reply.arrayBuffer()))
    } catch (error) {
      t.diagnostic(String(error))
      res.writeHead(500).end()
    }
  })
  const send = createCloudAiHttps(origin, ca)
  const client = backend.start(send)
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  assert.equal((await client.consent()).consentId, consentId)
  assert.equal((await client.submit(input)).id, jobId)
  assert.equal((await client.status(jobId)).status, 'succeeded')
  assert.deepEqual(await client.audio(jobId), new Uint8Array(input.audioWav))
  assert.equal((await client.cancel(jobId)).status, 'cancelled')
  await client.revokeConsent(consentId)
  assert.equal((await client.deleteAccountData()).state, 'requested')
  const preflight = {
    method: 'OPTIONS', path: '/cloud-ai/balance', signal: access.signal,
    headers: { authorization: 'Bearer ' + access.token },
  }
  await assert.rejects(send(preflight as unknown as CloudRequest), { code: 'invalid_cloud_route' })

  assert.deepEqual(received.map(({ method, path }) => method + ' ' + path), [
    'GET /cloud-ai/balance', 'POST /cloud-ai/consents', 'POST /cloud-ai/references',
    'POST /cloud-ai/references/' + referenceId, 'POST /cloud-ai/jobs', 'GET /cloud-ai/jobs/' + jobId,
    'GET /cloud-ai/jobs/' + jobId + '/audio', 'DELETE /cloud-ai/jobs/' + jobId,
    'DELETE /cloud-ai/consents/' + consentId, 'DELETE /cloud-ai/account/data',
  ])
  for (const { method, path, headerNames } of received) {
    assert.deepEqual(headerNames.filter(name => forbidden.test(name)), [], method + ' ' + path)
  }
})
