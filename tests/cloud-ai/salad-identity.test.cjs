'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { createSaladIdentityVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-identity.cjs')
const { error } = require('../../netlify/lib/cloud-ai/provider/protocol.cjs')

let josePath
try {
  const directory = process.env.CLOUD_AI_PILOT_DEPENDENCIES ?? join(__dirname, '../../netlify/lib/cloud-ai')
  josePath = createRequire(join(directory, 'package.json')).resolve('jose')
} catch { /* Run with the pinned pilot dependencies installed. */ }

test('Salad workload identity verification', { skip: !josePath }, async t => {
  const jose = await import(pathToFileURL(josePath).href)
  const { publicKey, privateKey } = await jose.generateKeyPair('ES256', { extractable: true })
  const key = { ...await jose.exportJWK(publicKey), kid: 'synthetic-salad-key' }
  const now = 1_800_000_000
  const expected = { organization: 'test-org', project: 'test-project', groupId: 'group-a', instanceId: 'instance-a' }
  const claims = {
    iss: 'https://salad.com',
    aud: 'urn:slipupclipz:cloud-ai:pilot-enrollment',
    iat: now - 1,
    exp: now + 60,
    organization_name: expected.organization,
    project_name: expected.project,
    container_group_id: expected.groupId,
    machine_id: expected.instanceId,
  }
  const makeVerifier = (keys = [key]) => createSaladIdentityVerifier({
    jwks: { keys }, jose, expected, now: () => now * 1000,
  })
  const verify = makeVerifier()
  const header = { alg: 'ES256', kid: key.kid }
  const jwt = (overrides = {}, headers = {}, signingKey = privateKey) =>
    new jose.SignJWT({ ...claims, ...overrides }).setProtectedHeader({ ...header, ...headers }).sign(signingKey)
  const deny = async (token, verifier = verify) =>
    assert.rejects(verifier(await token), error('pilot_enrollment_denied'))

  await t.test('returns only the frozen identity and millisecond expiry for a valid token', async () => {
    const result = await verify(await jwt())
    assert.deepEqual(result, { groupId: expected.groupId, instanceId: expected.instanceId, expiresAt: claims.exp * 1000 })
    assert.equal(Object.isFrozen(result), true)
    await verify(await jwt({ exp: claims.iat + 900 }))
  })

  for (const [name, overrides] of [
    ['wrong organization', { organization_name: 'org-b' }],
    ['wrong project', { project_name: 'project-b' }],
    ['wrong group', { container_group_id: 'group-b' }],
    ['wrong instance', { machine_id: 'instance-b' }],
    ['wrong issuer', { iss: 'https://other.invalid' }],
    ['wrong audience', { aud: 'other-audience' }],
    ['expired', { exp: now }],
    ['lifetime too long', { exp: claims.iat + 901 }],
    ['future issuance', { iat: now + 1 }],
    ['missing expiration', { exp: undefined }],
    ['missing issuance', { iat: undefined }],
  ]) {
    await t.test(name, () => deny(jwt(overrides)))
  }

  for (const [name, headers] of [
    ['unknown kid', { kid: 'unknown' }],
    ['missing kid', { kid: undefined }],
    ['embedded jwk header', { jwk: key }],
    ['jku header', { jku: 'https://other.invalid/keys' }],
    ['x5u header', { x5u: 'https://other.invalid/cert' }],
  ]) {
    await t.test(name, () => deny(jwt({}, headers)))
  }

  await t.test('crit header', async () => {
    const token = await new jose.SignJWT(claims)
      .setProtectedHeader({ ...header, crit: ['synthetic'], synthetic: true })
      .sign(privateKey, { crit: { synthetic: true } })
    await deny(token)
  })
  await t.test('HS256', () => deny(jwt({}, { alg: 'HS256' }, new Uint8Array(32))))
  await t.test('none', () => {
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
    return deny(`${encode({ ...header, alg: 'none' })}.${encode(claims)}.`)
  })
  await t.test('RS256', async () => {
    const rsa = await jose.generateKeyPair('RS256')
    await deny(jwt({}, { alg: 'RS256' }, rsa.privateKey))
  })
  await t.test('duplicate key ID', () => deny(jwt(), makeVerifier([key, key])))
  await t.test('private JWK', async () => {
    const privateJwk = { ...await jose.exportJWK(privateKey), kid: key.kid }
    await deny(jwt(), makeVerifier([privateJwk]))
  })
  await t.test('wrong curve', () => deny(jwt(), makeVerifier([{ ...key, crv: 'P-384' }])))
  await t.test('invalid signature with a matching kid', async () => {
    const other = await jose.generateKeyPair('ES256')
    await deny(jwt({}, {}, other.privateKey))
  })
})
