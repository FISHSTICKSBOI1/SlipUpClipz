'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync, sign } = require('node:crypto')
const { test } = require('node:test')
const { createCloudAiEntry } = require('../../netlify/lib/cloud-ai-entry.cjs')

const issuer = 'https://issuer.example/'
const audience = 'urn:cloud-ai:test'
const accountId = '59d726af-e98c-4757-ab0e-434722026509'
const subject = 'auth0|entry-test'
const env = { CLOUD_AI_ENABLED: 'true', AUTH0_ISSUER: issuer, AUTH0_AUDIENCE: audience }
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'entry-test', use: 'sig', alg: 'RS256' }

function makeEvent(claims = {}) {
  const iat = Math.floor(Date.now() / 1000)
  const [header, payload] = [
    { alg: 'RS256', kid: jwk.kid },
    { iss: issuer, aud: audience, sub: subject, iat, exp: iat + 300, scope: 'cloud-ai:generate', ...claims },
  ].map(value => Buffer.from(JSON.stringify(value)).toString('base64url'))
  const input = `${header}.${payload}`
  const signature = sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')
  return {
    httpMethod: 'GET',
    path: '/cloud-ai/jobs/fixture/audio',
    headers: { Authorization: `Bearer ${input}.${signature}` },
  }
}

function assertError(response, statusCode, error) {
  assert.deepEqual(response, {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify({ error }),
  })
}

test('the disabled flag wins before auth configuration, factory, JWKS and event access', async () => {
  const entry = createCloudAiEntry({
    env: { CLOUD_AI_ENABLED: 'TRUE', get AUTH0_ISSUER() { assert.fail('auth configuration read') } },
    createRuntime: () => assert.fail('runtime called'),
    fetchJwks: () => assert.fail('JWKS fetched'),
  })
  assertError(await entry({ get headers() { assert.fail('event read') } }), 503, 'cloud_unavailable')
})

test('missing or invalid Auth0 configuration fails before initializing the runtime', async t => {
  const log = t.mock.method(console, 'error', () => {})
  for (const invalid of [
    { AUTH0_ISSUER: undefined }, { AUTH0_ISSUER: 'http://issuer.example/' },
    { AUTH0_ISSUER: 'https://issuer.example' }, { AUTH0_ISSUER: 'https:///' }, { AUTH0_AUDIENCE: '' },
  ]) {
    const entry = createCloudAiEntry({
      env: { ...env, ...invalid },
      createRuntime: () => assert.fail('runtime called'),
      fetchJwks: () => assert.fail('JWKS fetched'),
    })
    assertError(await entry({}), 503, 'cloud_unavailable')
  }
  assert.equal(log.mock.callCount(), 5)
  for (const call of log.mock.calls) assert.deepEqual(call.arguments, ['cloud_ai_auth_config_invalid'])
})

test('shares initialization attempts, waits 30 seconds after failure and caches recovery', async t => {
  const log = t.mock.method(console, 'error', () => {})
  const event = makeEvent()
  const success = { statusCode: 200, body: 'ok' }
  let now = 0
  let calls = 0
  const entry = createCloudAiEntry({ env,
    now: () => now,
    createRuntime: async () => {
      calls++
      if (calls === 1) {
        now += 5_000
        throw new Error(event.headers.Authorization)
      }
      return { resolveAccount: () => accountId, handleCloudAi: () => success }
    },
    fetchJwks: async () => ({ keys: [jwk] }),
  })
  assert.equal(calls, 0)
  const failures = await Promise.all([entry(event), entry(event)])
  for (const failure of failures) assertError(failure, 503, 'cloud_unavailable')
  now += 29_999
  assertError(await entry(event), 503, 'cloud_unavailable')
  assert.equal(calls, 1)
  now++
  assert.deepEqual(await Promise.all([entry(event), entry(event)]), [success, success])
  now += 30_000
  assert.equal(await entry(event), success)
  assert.equal(calls, 2)
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['cloud_ai_runtime_unavailable']])
})

test('maps bearer failures to 401 with stable codes and omits token details', async () => {
  const entry = createCloudAiEntry({ env,
    createRuntime: () => ({
      handleCloudAi: () => assert.fail('cloud handler called'),
      resolveAccount: () => assert.fail('account resolver called'),
    }),
    fetchJwks: async () => ({ keys: [jwk] }),
  })
  assertError(await entry({ headers: {} }), 401, 'unauthenticated')
  const iat = Math.floor(Date.now() / 1000) - 300
  const expired = makeEvent({ iat, exp: iat + 60 })
  const response = await entry(expired)
  assertError(response, 401, 'token_expired')
  assert.ok(!response.body.includes(expired.headers.Authorization.slice(7)))
  assertError(await entry(makeEvent({ aud: 'urn:wrong-api' })), 401, 'unauthenticated')
})

test('maps key fetch and account resolution failures to 503', async () => {
  const event = makeEvent()
  const createRuntime = () => ({
    resolveAccount: async () => 'invalid-uuid',
    handleCloudAi: () => assert.fail('cloud handler called'),
  })
  const keyFailure = createCloudAiEntry({ env, createRuntime,
    fetchJwks: async () => { throw new Error(event.headers.Authorization) },
  })
  const accountFailure = createCloudAiEntry({ env, createRuntime, fetchJwks: async () => ({ keys: [jwk] }) })
  assertError(await keyFailure(event), 503, 'cloud_unavailable')
  assertError(await accountFailure(event), 503, 'cloud_unavailable')
})

test('maps an unexpected bearer verification error to 503', async () => {
  const entry = createCloudAiEntry({ env,
    createRuntime: () => ({
      resolveAccount: () => assert.fail('account resolver called'),
      handleCloudAi: () => assert.fail('cloud handler called'),
    }),
    fetchJwks: () => assert.fail('JWKS fetched'),
  })
  const event = { headers: { get Authorization() { throw new Error('sensitive header error') } } }
  assertError(await entry(event), 503, 'cloud_unavailable')
})

test('maps runtime throws and rejections to 503 and logs only a generic code', async t => {
  const log = t.mock.method(console, 'error', () => {})
  const event = makeEvent()
  const failure = new Error(event.headers.Authorization)
  const runtime = {
    resolveAccount: () => accountId,
    handleCloudAi: () => { throw failure },
  }
  const entry = createCloudAiEntry({ env,
    createRuntime: () => runtime,
    fetchJwks: async () => ({ keys: [jwk] }),
  })
  assertError(await entry(event), 503, 'cloud_unavailable')
  runtime.handleCloudAi = async () => { throw failure }
  assertError(await entry(event), 503, 'cloud_unavailable')
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ['cloud_ai_handler_unavailable'],
    ['cloud_ai_handler_unavailable'],
  ])
})

test('initializes once, forwards verified identity and returns the exact runtime result', async () => {
  const event = makeEvent({ permissions: ['balance:read', 'cloud-ai:generate'] })
  const wav = { statusCode: 200, headers: { 'Content-Type': 'audio/wav', 'Content-Length': '4' },
    body: 'UklGRg==', isBase64Encoded: true }
  let factories = 0
  let keyFetches = 0
  let handled = 0
  const entry = createCloudAiEntry({ env,
    createRuntime: async givenEnv => {
      factories++
      assert.equal(givenEnv, env)
      return {
        resolveAccount: async sub => {
          assert.equal(sub, subject)
          return accountId
        },
        handleCloudAi: async (received, identity) => {
          handled++
          assert.equal(received, event)
          assert.deepEqual(identity, { accountId, scopes: ['cloud-ai:generate', 'balance:read'] })
          return wav
        },
      }
    },
    fetchJwks: async url => {
      keyFetches++
      assert.equal(url, `${issuer}.well-known/jwks.json`)
      return { keys: [jwk] }
    },
  })
  assert.equal(factories, 0)
  const responses = await Promise.all([entry(event), entry(event)])
  for (const response of responses) assert.equal(response, wav)
  assert.equal(factories, 1)
  assert.equal(keyFetches, 1)
  assert.equal(handled, 2)
})

test('the CommonJS function exposes the v1 handler and fails closed with the runtime stub', async t => {
  const log = t.mock.method(console, 'error', () => {})
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('JWKS fetched'))
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name]
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
    process.env[name] = value
  }
  const fn = require('../../netlify/functions/cloud-ai.cjs')
  assert.equal(Object.hasOwn(fn, 'config'), false)
  assertError(await fn.handler(makeEvent()), 503, 'cloud_unavailable')
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['cloud_ai_runtime_unavailable']])
})
