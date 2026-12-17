import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { request } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloudAiAuth, listenForCloudCode, type CloudRefresh, type CloudRefreshStore } from './cloudAiAuth.ts'
import { createCloudAiClient, type CloudRequest } from './cloudAiClient.ts'
import { readDesktopCloudConfig } from './cloudAiConfig.ts'
import { createCloudRecovery } from './cloudAiRecovery.ts'
import { cloudEncryption, createCloudRefreshStore } from './cloudAiStorage.ts'

const issuer = 'https://auth.example.invalid/'
const audience = 'urn:slipup:cloud:test'
const clientId = 'desktop-test'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })

function accessToken(algorithm: string, lifetime: number) {
  const iat = Math.floor(Date.now() / 1000)
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const jwt = encode({ alg: algorithm, kid: 'fake-auth0-rsa' }) + '.' +
    encode({ iss: issuer, aud: audience, sub: 'test|desktop', iat, exp: iat + lifetime })
  return jwt + '.' + sign('RSA-SHA256', Buffer.from(jwt), privateKey).toString('base64url')
}

function callback(url: URL) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(url, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
}

function fakeAuth0(options: { alg?: string; lifetime?: number; store?: CloudRefreshStore;
  visitBrowser?: (url: URL) => Promise<void> } = {}) {
  let authorization: URL | undefined
  let persisted: CloudRefresh | null = null
  let rotation = 0
  let invalidGrant = false
  const writes: CloudRefresh[] = []
  const revoked: string[] = []
  const ended: string[] = []
  const store: CloudRefreshStore = options.store ?? {
    checkAvailable: () => {},
    read: async () => persisted,
    async write(record) { persisted = record; writes.push(record) },
    async clear() { persisted = null },
  }
  const auth = createCloudAiAuth({
    issuer, audience, clientId, store,
    onAccountEnded: account => { ended.push(account) },
    async openBrowser(url) {
      authorization = new URL(url)
      assert.equal(authorization.origin, new URL(issuer).origin)
      assert.equal(authorization.pathname, '/authorize')
      const params = authorization.searchParams
      assert.equal(params.get('response_type'), 'code')
      assert.equal(params.get('code_challenge_method'), 'S256')
      assert.equal(params.get('scope'), 'openid offline_access cloud-ai:generate')
      assert.match(params.get('state') ?? '', /^[\w-]{43}$/)
      if (options.visitBrowser) return options.visitBrowser(authorization)
      const redirect = new URL(params.get('redirect_uri')!)
      assert.equal(redirect.hostname, '127.0.0.1')
      assert.notEqual(redirect.port, '')
      redirect.search = new URLSearchParams({ state: 'wrong', code: 'fake-code' }).toString()
      assert.equal(await callback(redirect), 400)
      redirect.searchParams.set('state', params.get('state')!)
      assert.equal(await callback(redirect), 200)
    },
    async transport(url, requestOptions, body) {
      assert.equal(url.origin, new URL(issuer).origin)
      assert.equal(url.search, '')
      if (url.pathname === '/.well-known/jwks.json') {
        assert.equal(requestOptions.method, 'GET')
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'RS256', kid: 'fake-auth0-rsa' }] })
      }
      const form = new URLSearchParams(String(body))
      assert.equal(form.get('client_id'), clientId)
      if (url.pathname === '/oauth/revoke') {
        revoked.push(form.get('token')!)
        return new Response(null, { status: 200 })
      }
      assert.equal(url.pathname, '/oauth/token')
      if (form.get('grant_type') === 'authorization_code') {
        assert.equal(form.get('code'), 'fake-code')
        assert.equal(form.get('redirect_uri'), authorization!.searchParams.get('redirect_uri'))
        const verifier = form.get('code_verifier') ?? ''
        assert.match(verifier, /^[\w-]{43}$/)
        assert.equal(createHash('sha256').update(verifier).digest('base64url'), authorization!.searchParams.get('code_challenge'))
      } else {
        assert.equal(form.get('grant_type'), 'refresh_token')
        assert.equal(form.get('refresh_token'), 'fake-refresh-' + rotation)
        if (invalidGrant) return Response.json({ error: 'invalid_grant', error_description: 'private provider data' }, { status: 403 })
      }
      rotation += 1
      return Response.json({ access_token: accessToken(options.alg ?? 'RS256', options.lifetime ?? 900),
        refresh_token: 'fake-refresh-' + rotation, expires_in: 900, token_type: 'Bearer' })
    },
  })
  return { auth, writes, revoked, ended, store, reuseDetected: () => { invalidGrant = true } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fakeSecureStorage() {
  const records = new Map<string, string>()
  let locked = false
  let unreadable = false
  return {
    lock: (value: boolean) => { locked = value },
    corruptSession: () => { unreadable = true },
    isEncryptionAvailable: () => !locked,
    encryptString(value: string) {
      const id = 'opaque-test-record-' + records.size
      records.set(id, value)
      return Buffer.from(id)
    },
    decryptString(ciphertext: Buffer) {
      const value = records.get(ciphertext.toString())
      if (value === undefined || (unreadable && value.includes('"record":'))) throw new Error('Unreadable test record')
      return value
    },
  }
}

test('auth uses loopback PKCE, checks state, rotates once across concurrent refreshes and revokes on sign-out', async () => {
  const { auth, writes, revoked, ended } = fakeAuth0()
  assert.equal(await auth.session(), null)
  await auth.signIn()
  const first = (await auth.session())!
  assert.ok(first.token && first.expiresAt - Date.now() <= 900_000)
  assert.deepEqual(writes.map(record => record.token), ['fake-refresh-1'])
  const [second, same] = await Promise.all([auth.refresh(first), auth.refresh(first)])
  assert.equal(same, second)
  assert.equal(second.account, first.account)
  assert.deepEqual(writes.map(record => record.token), ['fake-refresh-1', 'fake-refresh-2'])
  await auth.signOut()
  assert.equal(await auth.session(), null)
  assert.equal(second.signal.aborted, true)
  assert.deepEqual(revoked, ['fake-refresh-2'])
  assert.deepEqual(ended, [first.account])
})

test('the loopback listener closes after a single valid callback and supports abort', async () => {
  const scope = new AbortController()
  const listener = await listenForCloudCode('test-state', scope.signal)
  const url = new URL(listener.redirectUri + '?state=test-state&code=test-code')
  assert.equal(await callback(url), 200)
  assert.equal(await listener.code, 'test-code')
  await assert.rejects(callback(url))
  const waiting = await listenForCloudCode('test-state', scope.signal)
  scope.abort()
  await assert.rejects(waiting.code, { code: 'sign_in_cancelled' })
})

test('refresh reuse failure removes the credential and ends the original account', async () => {
  const provider = fakeAuth0()
  await provider.auth.signIn()
  const session = (await provider.auth.session())!
  provider.reuseDetected()
  await assert.rejects(provider.auth.refresh(session), { code: 'unauthenticated' })
  assert.equal(session.signal.aborted, true)
  assert.equal(await provider.auth.session(), null)
  assert.deepEqual(provider.ended, [session.account])
})

for (const cause of ['sign-out', 'invalid_grant']) {
  test('the encrypted recovery record survives ' + cause + ' and is reconciled after same-account sign-in', async t => {
    const root = await mkdtemp(join(tmpdir(), 'slipup-cloud-recovery-'))
    t.after(() => rm(root, { recursive: true }))
    const storage = fakeSecureStorage()
    const store = createCloudRefreshStore(root, storage)
    const recovery = createCloudRecovery(join(root, 'recovery'), cloudEncryption(storage))
    const provider = fakeAuth0({ store })
    const { auth } = provider
    await auth.signIn()
    const session = (await auth.session())!
    const key = 'e0a5b83f-56f2-4ae1-8e21-d7f118bcde2b'
    const body = JSON.stringify({ idempotencyKey: key, referenceId: 'reference', consentId: 'consent',
      text: 'Synthetic prompt', refText: 'Synthetic transcript' })
    await recovery.write(session.account, { body })
    if (cause === 'sign-out') {
      await auth.signOut()
    } else {
      provider.reuseDetected()
      await assert.rejects(auth.refresh(session), { code: 'unauthenticated' })
    }
    assert.equal(await store.read(), null)
    assert.equal((await recovery.read(session.account))?.body, body)
    assert.equal(await recovery.read('other-account'), null)
    const returning = fakeAuth0({ store }).auth
    await returning.signIn()
    let lookups = 0
    const client = createCloudAiClient({ contract: 'v1.5', enabled: true, consentVersion: 'v1', recovery,
      session: returning.session, refresh: returning.refresh, invalidate: returning.invalidate,
      async request({ method, path }) {
        lookups += 1
        assert.equal(method, 'GET')
        assert.equal(path, '/cloud-ai/jobs?idempotencyKey=' + key)
        return Response.json({ id: 'charged-job', status: 'succeeded', createdAt: 1, updatedAt: 2,
          reservedCredits: 0, chargedCredits: 1 }, {
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
        })
      },
    })
    const recovered = await client.recover()
    assert.equal(recovered.state === 'job' && recovered.job.id, 'charged-job')
    assert.equal(lookups, 1)
    assert.equal((await recovery.read(session.account))?.body, undefined)
  })
}

test('401 invalidates the rejected current session and leaves a newer session intact', async () => {
  const { auth, writes } = fakeAuth0()
  await auth.signIn()
  const first = (await auth.session())!
  const sent = deferred<CloudRequest>()
  const respond = deferred<Response>()
  const client = createCloudAiClient({ contract: 'v1.5', enabled: true, consentVersion: 'v1',
    session: auth.session, refresh: auth.refresh, invalidate: auth.invalidate,
    async request(request) { sent.resolve(request); return respond.promise.then(response => response.clone()) },
    recovery: { read: async () => null, write: async () => {}, clear: async () => {} },
  })
  const pending = assert.rejects(client.balance(), { code: 'unauthenticated', status: 401 })
  assert.equal((await sent.promise).headers.authorization, 'Bearer ' + first.token)
  const second = await auth.refresh(first)
  respond.resolve(Response.json({ error: 'unauthenticated' }, { status: 401,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } }))
  await pending
  assert.equal(await auth.session(), second)
  await assert.rejects(client.balance(), { code: 'unauthenticated', status: 401 })
  await auth.signIn()
  assert.notEqual(await auth.session(), second)
  assert.equal(writes.length, 3)
})

test('secure storage is checked before the browser and resetting unreadable sign-in preserves recovery', async t => {
  const root = await mkdtemp(join(tmpdir(), 'slipup-cloud-reset-'))
  t.after(() => rm(root, { recursive: true }))
  const storage = fakeSecureStorage()
  const store = createCloudRefreshStore(root, storage)
  const recovery = createCloudRecovery(join(root, 'recovery'), cloudEncryption(storage))
  const account = 'a'.repeat(64)
  let browserOpens = 0
  const { auth } = fakeAuth0({ store, visitBrowser: async () => { browserOpens += 1; throw new Error('Fixture') } })
  storage.lock(true)
  await assert.rejects(auth.signIn(), { code: 'secure_storage_unavailable' })
  storage.lock(false)
  await store.write({ account, token: 'synthetic-unreadable-refresh' })
  await recovery.write(account, { jobId: 'owned-job' })
  storage.corruptSession()
  await assert.rejects(auth.session(), { code: 'saved_sign_in_unreadable' })
  await assert.rejects(auth.signIn(), { code: 'saved_sign_in_unreadable' })
  assert.equal(browserOpens, 0)
  await auth.resetSavedSignIn()
  assert.equal(await store.read(), null)
  assert.equal((await recovery.read(account))?.jobId, 'owned-job')
  await assert.rejects(auth.signIn(), { code: 'auth_unavailable' })
  assert.equal(browserOpens, 1)
})

test('closing the initiating window stops loopback sign-in and preserves an established session', async () => {
  const opened = deferred<URL>()
  const { auth, writes } = fakeAuth0({ visitBrowser: async url => { opened.resolve(url) } })
  const window = new AbortController()
  const pending = assert.rejects(auth.signIn(window.signal), { code: 'sign_in_cancelled' })
  const authorization = await opened.promise
  const redirect = new URL(authorization.searchParams.get('redirect_uri')!)
  redirect.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, code: 'fake-code' }).toString()
  window.abort()
  await pending
  await assert.rejects(callback(redirect))
  assert.deepEqual(writes, [])
  const reopened = new AbortController()
  const established = fakeAuth0().auth
  await established.signIn(reopened.signal)
  const session = await established.session()
  reopened.abort()
  assert.ok(session && !session.signal.aborted)
  assert.equal(await established.session(), session)
})

test('closing during the credential write rolls back the new sign-in', async () => {
  const writing = deferred<AbortSignal | undefined>()
  const finishWrite = deferred<void>()
  let record: CloudRefresh | null = null
  const { auth, revoked } = fakeAuth0({ store: {
    checkAvailable: () => {},
    read: async () => record,
    async write(next, signal) { writing.resolve(signal); await finishWrite.promise; record = next },
    async clear() { record = null },
  } })
  const window = new AbortController()
  const pending = assert.rejects(auth.signIn(window.signal), { code: 'sign_in_cancelled' })
  const signal = await writing.promise
  window.abort()
  assert.equal(signal?.aborted, true)
  finishWrite.resolve()
  await pending
  assert.equal(record, null)
  assert.equal(await auth.session(), null)
  assert.deepEqual(revoked, ['fake-refresh-1'])
})

for (const [name, options] of [
  ['non-RS256 tokens', { alg: 'HS256' }],
  ['tokens with a lifetime above 15 minutes', { lifetime: 901 }],
] as const) {
  test('auth rejects ' + name, async () => {
    const provider = fakeAuth0(options)
    await assert.rejects(provider.auth.signIn(), { code: 'invalid_auth_token' })
    assert.equal(await provider.auth.session(), null)
    assert.deepEqual(provider.writes, [])
    assert.deepEqual(provider.revoked, ['fake-refresh-1'])
  })
}

test('refresh storage writes an opaque record and refuses an unavailable or plaintext backend', async t => {
  const root = await mkdtemp(join(tmpdir(), 'slipup-cloud-store-'))
  t.after(() => rm(root, { recursive: true }))
  const record = { account: 'a'.repeat(64), token: 'offline-refresh-fixture' }
  let available = false
  let backend = 'basic_text'
  const encrypted = Buffer.from('test ciphertext')
  let plain = ''
  const store = createCloudRefreshStore(root, {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString(value) { plain = value; return encrypted },
    decryptString(cipher) { assert.deepEqual(cipher, encrypted); return plain },
  })
  await assert.rejects(store.write(record))
  available = true
  await assert.rejects(store.write(record))
  assert.equal(await store.read(), null)
  backend = 'test-encryption'
  await store.write(record)
  assert.deepEqual(await readFile(join(root, 'session')), encrypted)
  assert.deepEqual(await store.read(), record)
  available = false
  await store.clear()
  assert.equal(await store.read(), null)
})

test('Cloud AI config requires explicit opt-in and all production inputs', () => {
  const env = {
    SLIPUP_CLOUD_AI_AUTH0_DOMAIN: 'auth.example.invalid', SLIPUP_CLOUD_AI_AUTH0_CLIENT_ID: clientId,
    SLIPUP_CLOUD_AI_AUTH0_AUDIENCE: audience, SLIPUP_CLOUD_AI_API_BASE_URL: 'https://api.example.invalid',
    SLIPUP_CLOUD_AI_CONSENT_VERSION: 'test-version', SLIPUP_CLOUD_AI_CONSENT_TEXT: 'Consent text fixture.',
  }
  assert.equal(readDesktopCloudConfig(env), null)
  const enabled = { ...env, SLIPUP_CLOUD_AI_ENABLED: 'true' }
  assert.equal(readDesktopCloudConfig(enabled)?.issuer, issuer)
  assert.equal(readDesktopCloudConfig({ ...enabled, SLIPUP_CLOUD_AI_AUTH0_AUDIENCE: '' }), null)
  assert.equal(readDesktopCloudConfig({ ...enabled, SLIPUP_CLOUD_AI_API_BASE_URL: 'https://127.0.0.1:8040' }), null)
})
