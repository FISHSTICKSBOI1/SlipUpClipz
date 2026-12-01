'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash, generateKeyPairSync, randomUUID, sign } = require('node:crypto')
const { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { request } = require('node:https')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve, sep } = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const dev = '../../tools/desktop-cloud-preview/cloud-ai-dev-server'
const { loadConfig, DEV_AUDIENCE, LOCAL_SUBJECT } = require(dev + '/config.cjs')
const { syntheticWav } = require(dev + '/mock-provider.cjs')
const { createLocalKey, createBearerVerifier, mintToken } = require(dev + '/bearer.cjs')
const { startDevServer } = require(dev + '/server.cjs')
const { inspectWav } = require('../../netlify/lib/cloud-ai/wav.cjs')

const cleanEnv = { SLIPUP_CLOUD_TEST_PG_BIN: process.env.SLIPUP_CLOUD_TEST_PG_BIN || 'offline-test',
  CLOUD_AI_TEST_OPENSSL: process.env.CLOUD_AI_TEST_OPENSSL }
const pg = Boolean(process.env.SLIPUP_CLOUD_TEST_PG_BIN)

test('dev startup rejects production mode, nonnumeric binds and configured databases before opening resources', async () => {
  for (const [argv, env, message] of [
    [[], { NODE_ENV: 'production' }, 'dev_server_forbidden'],
    [[], { CLOUD_AI_ENABLED: 'true' }, 'dev_server_forbidden'],
    [['--bind', '0.0.0.0'], {}, 'numeric_loopback_required'],
    [['--bind', 'localhost'], {}, 'numeric_loopback_required'],
    [['--db-host', '10.0.0.1'], {}, 'numeric_loopback_required'],
    [[], { CLOUD_AI_DATABASE_URL: 'postgresql://secret@example.invalid/db' }, 'external_database_configuration_forbidden'],
    [[], { CLOUD_AI_MIGRATION_DATABASE_URL: 'postgresql://secret@example.invalid/db' }, 'external_database_configuration_forbidden'],
    [[], { PGHOST: 'example.invalid' }, 'external_database_configuration_forbidden'],
    [['--auth0-issuer', 'https://slipup-prod.us.auth0.com/', '--auth0-audience', DEV_AUDIENCE, '--auth0-jwks', 'x'],
      {}, 'auth0_dev_configuration_required'],
    [['--auth0-issuer', 'https://slipup-dev.us.auth0.com/', '--auth0-audience', 'urn:cloud-ai:prod', '--auth0-jwks', 'x'],
      {}, 'auth0_dev_configuration_required'],
  ]) await assert.rejects(startDevServer({ argv, env: { ...cleanEnv, ...env } }), { message })
  assert.equal(loadConfig(['--bind', '::1', '--db-host', '::1'], cleanEnv).dbHost, '::1')
})

test('locally minted ES256 tokens enforce time, signature, key separation and the dev audience', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-dev-bearer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const key = join(root, 'key.json'), other = join(root, 'other.json')
  const publicKey = createLocalKey(key)
  createLocalKey(other)
  let at = 1_800_000_000_000
  let mappings = 0
  const verify = createBearerVerifier({ publicKey, now: () => at, resolveAccount(subject) {
    mappings++
    assert.equal(subject, LOCAL_SUBJECT)
    return 'mapped-account'
  } })
  const token = mintToken(key, { now: () => at, ttl: 15 })
  assert.deepEqual(await verify('Bearer ' + token), { accountId: 'mapped-account', subject: LOCAL_SUBJECT,
    scopes: ['cloud-ai:generate'], expiresAt: at + 15000 })
  const [header, claims, signature] = token.split('.')
  const payload = JSON.parse(Buffer.from(claims, 'base64url'))
  assert.equal(payload.aud, DEV_AUDIENCE)
  const corrupted = Buffer.from(signature, 'base64url')
  corrupted[0] ^= 1
  for (const invalid of [mintToken(other, { now: () => at }), `${header}.${claims}.${corrupted.toString('base64url')}`,
    mintToken(key, { now: () => at + 1000 }), 'x'.repeat(4097)])
    await assert.rejects(verify('Bearer ' + invalid), { message: 'unauthenticated' })
  assert.throws(() => mintToken(key, { ttl: 901 }), /invalid_mint_options/)
  at += 15000
  await assert.rejects(verify('Bearer ' + token), { message: 'token_expired' })
  assert.equal(mappings, 1)
})

test('optional Auth0 DEV verification uses only supplied public JWKS and pins issuer, audience and RS256', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-auth0-dev-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwks = join(root, 'jwks.json')
  writeFileSync(jwks, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'local-test', alg: 'RS256' }] }))
  const issuer = 'https://slipup-dev.us.auth0.com/'
  const { auth0 } = loadConfig(['--auth0-issuer', issuer, '--auth0-audience', DEV_AUDIENCE, '--auth0-jwks', jwks], cleanEnv)
  const now = () => 1_800_000_000_000
  const verify = createBearerVerifier({ auth0, now, resolveAccount: subject => subject })
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  function token(overrides = {}, header = {}) {
    const input = encode({ alg: 'RS256', kid: 'local-test', ...header }) + '.' + encode({
      sub: 'auth0|offline-dev-test', iss: issuer, aud: [DEV_AUDIENCE, issuer + 'userinfo'],
      iat: now() / 1000, exp: now() / 1000 + 120, scope: 'openid cloud-ai:generate', ...overrides,
    })
    return 'Bearer ' + input + '.' + sign('sha256', Buffer.from(input), privateKey).toString('base64url')
  }
  assert.equal((await verify(token())).accountId, 'auth0|offline-dev-test')
  for (const invalid of [token({ iss: 'https://slipup-prod.us.auth0.com/' }), token({ aud: 'urn:prod' }),
    token({ nbf: now() / 1000 + 1 }), token({ exp: now() / 1000 + 901 }), token({}, { alg: 'HS256' }),
    token({}, { kid: 'untrusted' })]) await assert.rejects(verify(invalid), { message: 'unauthenticated' })
})

test('mock PCM is a generated RIFF tone with the expected duration and frequency', () => {
  for (const frequency of [440, 660]) {
    const wav = syntheticWav(frequency)
    assert.deepEqual(inspectWav(wav, { reference: true }), { bytes: 72044, durationMs: 1500 })
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
    let cycles = 0
    for (let i = 46; i < wav.length; i += 2) {
      if (wav.readInt16LE(i - 2) <= 0 && wav.readInt16LE(i) > 0) cycles++
    }
    assert.equal(cycles, frequency * 1.5)
    assert.equal(wav.readInt16LE(46), Math.round(8192 * Math.sin(2 * Math.PI * frequency / 24000)))
  }
})

test('production runtime and Netlify functions have no import of the dev server or environment hook for the mock', () => {
  const netlify = resolve(__dirname, '../../netlify')
  const runtime = join(netlify, 'lib/cloud-ai/runtime.cjs')
  const directory = realpathSync(resolve(__dirname, dev))
  const visited = new Set()
  function walk(file) {
    const canonical = realpathSync(file)
    assert.ok(!canonical.startsWith(directory + sep), 'production can import the dev server')
    if (visited.has(canonical) || !/\.[cm]?[jt]sx?$/.test(canonical)) return
    visited.add(canonical)
    const code = readFileSync(canonical, 'utf8')
    assert.doesNotMatch(code, /cloud-ai-dev-server|mock-provider\.cjs|mint-token\.cjs/)
    for (const match of code.matchAll(/(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s+|\bimport\s+)\s*['"](\.[^'"]+)['"]/g)) {
      walk(createRequire(canonical).resolve(match[1]))
    }
  }
  walk(runtime)
  const functions = join(netlify, 'functions')
  if (existsSync(functions)) {
    for (const entry of readdirSync(functions, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) walk(join(entry.parentPath, entry.name))
  }
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict')
    const target = ${JSON.stringify(runtime)}
    const { createCloudAiRuntimeFromEnv } = require(target)
    Object.assign(process.env, {
      NODE_ENV: 'production', CLOUD_AI_ENABLED: 'true', CLOUD_AI_PROVIDER: 'mock',
      CLOUD_AI_MOCK_PROVIDER: 'true', CLOUD_AI_DEV_SERVER: 'true', CLOUD_AI_CREDIT_SOURCE: 'dev',
      CLOUD_AI_DATABASE_URL: 'postgresql://cloud_ai_app:fake@127.0.0.1:5432/slipupclipz_cloud_ai',
      CLOUD_AI_DB_TLS: 'loopback-only', CLOUD_AI_MEDIA_KEY: Buffer.alloc(32).toString('base64'),
    })
    const runtime = createCloudAiRuntimeFromEnv(process.env, {
      telemetry() {},
      creditIntake: { resolveSku() { assert.fail('dev reached the SKU resolver') }, resolveReversal() {} },
      additionalGrantSource: { source: 'dev', vendor: 'dev', acceptsId: () => true },
    })
    runtime.handleCloudAi({ httpMethod: 'GET', path: '/cloud-ai/capacity' }, {
      accountId: '12345678-1234-1234-1234-123456789abc', scopes: ['cloud-ai:generate'],
    }).then(async response => {
      assert.equal(response.statusCode, 503)
      assert.deepEqual(JSON.parse(response.body), { error: 'capacity_unavailable' })
      await assert.rejects(runtime.grantCredits({ source: 'dev', purchaseEventId: 'dev:seed_' + 'a'.repeat(48),
        sku: 'dev-seed', accountId: '12345678-1234-1234-1234-123456789abc', credits: 1, occurredAt: Date.now() }),
      { code: 'invalid_purchase' })
      assert.ok(!Object.keys(require.cache).some(path => /cloud-ai-dev-server/.test(path)))
      await runtime.close()
    }).catch(error => { console.error(error); process.exitCode = 1 })
  `], { windowsHide: true, timeout: 10000 })
})

function api(server, token, ca = readFileSync(server.caPath)) {
  return (method, path, body) => new Promise((resolve, reject) => {
    const encoded = Buffer.isBuffer(body) ? body : body && Buffer.from(JSON.stringify(body))
    const req = request(new URL('/cloud-ai' + path, server.baseUrl), {
      method, ca, headers: { ...(token && { authorization: 'Bearer ' + token }),
        ...(encoded && { 'content-length': encoded.length, 'content-type': Buffer.isBuffer(body) ? 'audio/wav' : 'application/json' }) },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const bytes = Buffer.concat(chunks)
        const audio = res.headers['content-type'] === 'audio/wav'
        try { resolve({ status: res.statusCode, headers: res.headers, body: audio ? bytes : JSON.parse(bytes) }) }
        catch (error) { reject(error) }
      })
    })
    req.setTimeout(5000, () => req.destroy(new Error('request_timed_out')))
    req.on('error', reject)
    req.end(encoded)
  })
}

async function submit(call, server) {
  const consent = await call('POST', '/consents', { consentVersion: 'dev-v1.4', speakerAttestation: true })
  assert.equal(consent.status, 200)
  const { consentId } = consent.body
  const text = 'Synthetic integration prompt', refText = 'Synthetic reference fixture'
  const requestDigest = createHash('sha256').update(JSON.stringify([text, refText])).digest('hex')
  const ref = await call('POST', '/references', { consentId, sha256: server.referenceSha256, requestDigest })
  assert.equal(ref.status, 200)
  const { referenceId } = ref.body
  const path = '/references/' + referenceId
  assert.deepEqual((await call('POST', path, syntheticWav(420))).body, { error: 'invalid_audio' })
  assert.deepEqual((await call('POST', path, readFileSync(server.referencePath))).body, { staged: true })
  const payload = { idempotencyKey: randomUUID(), referenceId, consentId, text, refText }
  const admitted = await call('POST', '/jobs', payload)
  assert.equal(admitted.status, 200)
  assert.equal(admitted.body.status, 'queued')
  assert.equal(admitted.body.reservedCredits, 1)
  assert.ok(+admitted.headers['retry-after'] > 0)
  return { id: admitted.body.id, payload }
}

async function waitFor(call, id, states) {
  for (let i = 0; i < 100; i++) {
    const response = await call('GET', '/jobs/' + id)
    assert.equal(response.status, 200)
    if (states.includes(response.body.status)) return response.body
    await delay(40)
  }
  assert.fail('job did not reach ' + states.join('/'))
}

test('disposable HTTPS dev flow uses the real reference, ledger, job, cancellation and audio paths', { skip: !pg, timeout: 60000 }, async t => {
  const server = await startDevServer({ argv: ['--credits', '5', '--delay-ms', '1100'], env: cleanEnv })
  t.after(() => server.close())
  const token = execFileSync(process.execPath, [resolve(__dirname, dev, 'mint-token.cjs'), '--key', server.tokenKeyPath],
    { encoding: 'utf8', windowsHide: true }).trim()
  assert.equal(server.seededCredits, 5)
  assert.equal(server.creditSource, 'dev')
  const call = api(server, token)
  await assert.rejects(api(server, token, null)('GET', '/balance'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
  assert.deepEqual((await api(server)('GET', '/balance')).body, { error: 'unauthenticated' })
  assert.deepEqual((await call('GET', '/balance')).body, { available: 5, reserved: 0 })
  const { id, payload } = await submit(call, server)
  assert.deepEqual((await call('GET', '/balance')).body, { available: 4, reserved: 1 })
  assert.equal((await call('POST', '/jobs', payload)).body.id, id)
  assert.equal((await call('GET', '/jobs?idempotencyKey=' + payload.idempotencyKey)).body.id, id)
  assert.equal((await api(server, mintToken(server.tokenKeyPath, { subject: 'dev|other' }))('GET', '/jobs/' + id)).status, 404)
  const completed = await waitFor(call, id, ['succeeded'])
  assert.equal(completed.chargedCredits, 1)
  const wav = await call('GET', '/jobs/' + id + '/audio')
  assert.equal(wav.status, 200)
  assert.equal(wav.headers['content-type'], 'audio/wav')
  assert.equal(wav.headers['cache-control'], 'no-store')
  assert.equal(wav.headers['x-content-type-options'], 'nosniff')
  assert.equal(Number(wav.headers['content-length']), wav.body.length)
  assert.deepEqual(wav.body, syntheticWav())
  assert.deepEqual((await call('GET', '/balance')).body, { available: 4, reserved: 0 })

  const second = await submit(call, server)
  await waitFor(call, second.id, ['running'])
  assert.deepEqual((await call('GET', '/balance')).body, { available: 3, reserved: 1 })
  assert.equal((await call('DELETE', '/jobs/' + second.id)).body.status, 'cancelled')
  assert.equal((await call('GET', '/jobs/' + second.id + '/audio')).status, 410)
  assert.deepEqual((await call('GET', '/balance')).body, { available: 4, reserved: 0 })
  await server.close()
  assert.equal(existsSync(server.tokenKeyPath), false)
})

test('mock failure injection releases the held credit and prohibits output', { skip: !pg, timeout: 60000 }, async t => {
  const server = await startDevServer({ argv: ['--credits', '2', '--fail-generation'], env: cleanEnv })
  t.after(() => server.close())
  const call = api(server, mintToken(server.tokenKeyPath))
  const { id } = await submit(call, server)
  const job = await waitFor(call, id, ['failed'])
  assert.equal(job.chargedCredits, 0)
  assert.equal((await call('GET', '/jobs/' + id + '/audio')).status, 410)
  assert.deepEqual((await call('GET', '/balance')).body, { available: 2, reserved: 0 })
})
