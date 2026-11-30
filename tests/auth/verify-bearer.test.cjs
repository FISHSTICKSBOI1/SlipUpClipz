'use strict'

const assert = require('node:assert/strict')
const { createHmac, generateKeyPairSync, sign } = require('node:crypto')
const { test } = require('node:test')
const { AuthError, AuthUnavailableError, createVerifyBearer } = require('../../netlify/lib/auth/verify-bearer.cjs')

const issuer = 'https://issuer.example/'
const audience = 'urn:cloud-ai:test'
const jwksUrl = `${issuer}.well-known/jwks.json`
const subject = 'auth0|test-user'
const accountId = '4ce86787-cf05-42a6-8a9f-e7c7d5018e6c'
const timeSec = 1_800_000_000

function makeKey(kid, modulusLength = 2048) {
  const keyPair = generateKeyPairSync('rsa', { modulusLength })
  return { ...keyPair, jwk: { ...keyPair.publicKey.export({ format: 'jwk' }), kid } }
}

const key = makeKey('current')
const nextKey = makeKey('next')
const weakKey = makeKey('weak', 1024)
const encodeJson = value => Buffer.from(JSON.stringify(value)).toString('base64url')

function makeToken({ claims, header, signingKey = key, signer } = {}) {
  const payload = { iss: issuer, aud: audience, sub: subject, iat: timeSec, exp: timeSec + 300, ...claims }
  const joseHeader = { alg: 'RS256', kid: signingKey.jwk.kid, typ: 'JWT', ...header }
  const input = `${encodeJson(joseHeader)}.${encodeJson(payload)}`
  const data = Buffer.from(input)
  const signature = signer ? signer(data) : sign('RSA-SHA256', data, signingKey.privateKey)
  return `${input}.${signature.toString('base64url')}`
}

function setup(options = {}, resolver = async () => accountId) {
  let nowMs = timeSec * 1000
  const counters = { fetch: 0, resolve: 0 }
  const { fetchJwks = async () => ({ keys: [key.jwk] }), ...overrides } = options
  const verify = createVerifyBearer({ issuer, audience, jwksUrl, now: () => nowMs, ...overrides,
    fetchJwks: async url => {
      counters.fetch++
      assert.equal(url, jwksUrl)
      return fetchJwks(counters.fetch)
    },
  })
  const verifyHeaders = headers => verify(headers, {
    resolveAccount: async sub => {
      counters.resolve++
      return resolver(sub)
    },
  })
  return {
    counters,
    advance: ms => { nowMs += ms },
    verifyHeaders,
    verifyToken: token => verifyHeaders({ aUtHoRiZaTiOn: `Bearer ${token}` }),
  }
}

function authError(code = 'unauthenticated') {
  return error => error instanceof AuthError && error.status === 401 && error.code === code && error.message === code
}

function unavailable(error) {
  return error instanceof AuthUnavailableError && error.status === 503 &&
    error.code === 'cloud_unavailable' && error.message === 'cloud_unavailable'
}

test('verifies an RS256 token and resolves its subject, merging and deduplicating scopes', async () => {
  const auth = setup({}, async sub => {
    assert.equal(sub, subject)
    return accountId
  })
  const token = makeToken({
    claims: {
      aud: ['urn:another-api', audience],
      scope: ' balance:read  cloud-ai:generate ',
      permissions: ['cloud-ai:generate', 'consents:write', '', 42, null],
    },
    header: { typ: 'at+jwt' },
  })
  assert.deepEqual(await auth.verifyToken(token), {
    accountId,
    subject,
    scopes: ['balance:read', 'cloud-ai:generate', 'consents:write'],
    expiresAt: (timeSec + 300) * 1000,
  })
  assert.equal((await auth.verifyToken(makeToken({ header: { typ: undefined } }))).accountId, accountId)
  assert.deepEqual(auth.counters, { fetch: 1, resolve: 2 })
})

test('enforces the NumericDate and lifetime boundaries with clock skew', async () => {
  const auth = setup()
  await auth.verifyToken(makeToken({ claims: { iat: timeSec + 60, nbf: timeSec + 60, exp: timeSec + 960 } }))
  await auth.verifyToken(makeToken({ claims: { iat: timeSec - 900, exp: timeSec - 59 } }))
  await assert.rejects(auth.verifyToken(makeToken({ claims: { iat: timeSec - 900, exp: timeSec - 60 } })),
    authError('token_expired'))

  const strict = setup({ clockSkewSec: 0, maxLifetimeSec: 120 })
  await strict.verifyToken(makeToken({ claims: { exp: timeSec + 120 } }))
  await assert.rejects(strict.verifyToken(makeToken({ claims: { exp: timeSec + 121 } })), authError())
  await assert.rejects(strict.verifyToken(makeToken({ claims: { nbf: timeSec + 1 } })), authError())
})

for (const [name, claims] of Object.entries({
  'future nbf': { nbf: timeSec + 61 },
  'future iat': { iat: timeSec + 61 },
  'lifetime over 15 minutes': { exp: timeSec + 901 },
  'wrong issuer': { iss: issuer.slice(0, -1) },
  'wrong audience string': { aud: 'urn:another-api' },
  'wrong audience array': { aud: ['urn:another-api'] },
  'missing expiry': { exp: undefined },
  'nonnumeric expiry': { exp: String(timeSec + 300) },
  'missing issued-at time': { iat: undefined },
  'expiry before issuance': { exp: timeSec - 1 },
  'invalid nbf': { nbf: null },
  'empty subject': { sub: '' },
  'overlong subject': { sub: 's'.repeat(256) },
})) {
  test(`rejects a signed token with ${name} before resolving an account`, async () => {
    const auth = setup()
    await assert.rejects(auth.verifyToken(makeToken({ claims })), authError())
    assert.equal(auth.counters.resolve, 0)
  })
}

test('rejects unsigned, HS256 and ES256 tokens before loading keys', async () => {
  const auth = setup()
  const publicPem = key.publicKey.export({ type: 'spki', format: 'pem' })
  const tokens = [
    makeToken({ header: { alg: 'none' }, signer: () => Buffer.alloc(0) }),
    makeToken({ header: { alg: 'HS256' }, signer: data => createHmac('sha256', publicPem).update(data).digest() }),
    makeToken({ header: { alg: 'ES256' } }),
  ]
  for (const token of tokens) await assert.rejects(auth.verifyToken(token), authError())
  assert.deepEqual(auth.counters, { fetch: 0, resolve: 0 })
})

test('rejects prohibited JOSE fields, missing kid and unsupported typ before loading keys', async () => {
  const auth = setup()
  const headers = [
    { jku: 'https://other.example/jwks.json' }, { x5u: null }, { jwk: key.jwk },
    { x5c: [] }, { crit: [] }, { kid: undefined }, { kid: '' }, { typ: 'JWS' },
  ]
  for (const header of headers) await assert.rejects(auth.verifyToken(makeToken({ header })), authError())
  assert.deepEqual(auth.counters, { fetch: 0, resolve: 0 })
})

test('rejects RS256 signatures from the wrong key', async () => {
  const auth = setup()
  const token = makeToken({ signingKey: nextKey, header: { kid: key.jwk.kid } })
  await assert.rejects(auth.verifyToken(token), authError())
  assert.deepEqual(auth.counters, { fetch: 1, resolve: 0 })
})

test('rejects unusable JWKs including a 1024-bit RSA key', async () => {
  const auth = setup({ fetchJwks: async () => ({ keys: [
    weakKey.jwk,
    { ...key.jwk, kid: 'encrypt', use: 'enc' },
    { ...key.jwk, kid: 'wrong-alg', alg: 'PS256' },
    { ...key.jwk, kid: 'wrong-kty', kty: 'EC' },
  ] }) })
  await assert.rejects(auth.verifyToken(makeToken({ signingKey: weakKey })), authError())
  for (const kid of ['encrypt', 'wrong-alg', 'wrong-kty']) {
    await assert.rejects(auth.verifyToken(makeToken({ header: { kid } })), authError())
  }
  assert.equal(auth.counters.resolve, 0)
})

test('an unknown kid forces one refresh and shares a 30-second cooldown across kids', async () => {
  const auth = setup()
  await auth.verifyToken(makeToken())
  const unknown = makeToken({ header: { kid: 'unknown' } })
  await assert.rejects(auth.verifyToken(unknown), authError())
  assert.equal(auth.counters.fetch, 2)
  auth.advance(29_999)
  await assert.rejects(auth.verifyToken(makeToken({ header: { kid: 'other-unknown' } })), authError())
  assert.equal(auth.counters.fetch, 2)
  auth.advance(1)
  await assert.rejects(auth.verifyToken(unknown), authError())
  assert.deepEqual(auth.counters, { fetch: 3, resolve: 1 })
})

test('concurrent requests for a rotated kid share a refresh and retire the old key', async () => {
  const auth = setup({ fetchJwks: async call => ({ keys: call === 1 ? [key.jwk] : [nextKey.jwk] }) })
  await auth.verifyToken(makeToken())
  const rotated = makeToken({ signingKey: nextKey })
  const results = await Promise.all([auth.verifyToken(rotated), auth.verifyToken(rotated)])
  assert.deepEqual(results[1], results[0])
  assert.equal(results[0].accountId, accountId)
  await assert.rejects(auth.verifyToken(makeToken()), authError())
  assert.deepEqual(auth.counters, { fetch: 2, resolve: 3 })
})

test('coalesces initial requests and refreshes cached keys at the ten-minute TTL', async () => {
  const auth = setup()
  const token = makeToken({ claims: { exp: timeSec + 900 } })
  await Promise.all([auth.verifyToken(token), auth.verifyToken(token)])
  assert.equal(auth.counters.fetch, 1)
  auth.advance(599_999)
  await auth.verifyToken(token)
  assert.equal(auth.counters.fetch, 1)
  auth.advance(1)
  await auth.verifyToken(token)
  assert.equal(auth.counters.fetch, 2)
})

test('covers JWKS failures on initial loads and forced refreshes without exposing details', async () => {
  const token = makeToken()
  const auth = setup({ fetchJwks: async call => {
    if (call === 2) return { keys: [key.jwk] }
    throw new Error(token)
  } })
  await assert.rejects(auth.verifyToken(token), unavailable)
  await auth.verifyToken(token)
  await assert.rejects(auth.verifyToken(makeToken({ header: { kid: 'unknown' } })), unavailable)
  assert.deepEqual(auth.counters, { fetch: 3, resolve: 1 })
})

test('rejects missing, garbled, duplicate or oversized Authorization headers and tokens', async () => {
  const auth = setup()
  const token = makeToken()
  const invalid = [
    undefined, {}, { Authorization: ['Bearer token'] }, { Authorization: 'Bearer garbled' },
    { Authorization: `Basic ${token}` }, { Authorization: `Bearer ${token}\n` },
    { Authorization: 'Bearer ' + 'a'.repeat(8192) },
    { Authorization: `Bearer ${makeToken({ claims: { extra: 'a'.repeat(3500) } })}` },
    { Authorization: `Bearer ${token}`, authorization: `Bearer ${token}` },
  ]
  for (const headers of invalid) await assert.rejects(auth.verifyHeaders(headers), authError())
  assert.deepEqual(auth.counters, { fetch: 0, resolve: 0 })
})

test('returns an unavailable error for failed or non-UUID account resolution', async () => {
  const token = makeToken()
  await assert.rejects(setup({}, async () => 'not-a-uuid').verifyToken(token), unavailable)
  await assert.rejects(setup({}, async () => { throw new Error(token) }).verifyToken(token), unavailable)
})
