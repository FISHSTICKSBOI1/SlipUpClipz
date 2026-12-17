import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadDesktopCloudConfig } from './cloudAiConfig.ts'

const consentText = '  I have permission to use this voice.\r\nI agree. 🎙️  \n'
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const inline = {
  schemaVersion: 1,
  enabled: true,
  auth0Domain: 'auth.example.invalid',
  clientId: 'packaged-client',
  audience: 'urn:slipup:packaged',
  apiBaseUrl: 'https://api.example.invalid/',
  consentVersion: 'packaged-v1',
  consentText,
  consentSha256: sha256(consentText),
}
const expected = {
  issuer: 'https://auth.example.invalid/', clientId: inline.clientId, audience: inline.audience,
  apiOrigin: 'https://api.example.invalid', consentVersion: inline.consentVersion, consentText,
}
const devEnv: NodeJS.ProcessEnv = {
  SLIPUP_CLOUD_AI_ENABLED: 'true',
  SLIPUP_CLOUD_AI_AUTH0_DOMAIN: ' https://dev-auth.example.invalid:9443/ ',
  SLIPUP_CLOUD_AI_AUTH0_CLIENT_ID: ' dev-client ',
  SLIPUP_CLOUD_AI_AUTH0_AUDIENCE: ' urn:slipup:dev ',
  SLIPUP_CLOUD_AI_API_BASE_URL: ' https://dev-api.example.invalid/ ',
  SLIPUP_CLOUD_AI_CONSENT_VERSION: ' dev-v1 ',
  SLIPUP_CLOUD_AI_CONSENT_TEXT: ' Dev consent text. ',
}

function fixture(t: TestContext) {
  const temp = mkdtempSync(join(tmpdir(), 'slipup-cloud-config-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const appRoot = join(temp, 'resources', 'app')
  const configDir = join(appRoot, 'build', 'cloud-ai')
  mkdirSync(configDir, { recursive: true })
  const configPath = join(configDir, 'production.json')
  return {
    appRoot, configPath,
    write: (value: unknown) => writeFileSync(configPath, JSON.stringify(value)),
    packaged: (env: NodeJS.ProcessEnv = devEnv) => loadDesktopCloudConfig({ isPackaged: true, appRoot, env }),
  }
}

test('packaged config ignores all development environment values', t => {
  const f = fixture(t)
  f.write(inline)
  assert.deepEqual(f.packaged(), { config: expected, reason: null })
  assert.deepEqual(f.packaged({ ...devEnv, SLIPUP_CLOUD_AI_ENABLED: 'false' }), { config: expected, reason: null })
})

test('a missing packaged file cannot fall back to a complete development environment', t => {
  const f = fixture(t)
  assert.deepEqual(f.packaged(), { config: null, reason: 'config_missing' })
})

test('malformed JSON and invalid packaged schemas fail closed', t => {
  const f = fixture(t)
  const invalid = { config: null, reason: 'config_invalid' }
  writeFileSync(f.configPath, '{"enabled":')
  assert.deepEqual(f.packaged(), invalid)
  for (const value of [null, [], { ...inline, clientSecret: 'unexpected' }, { ...inline, enabled: 'true' },
    { ...inline, clientId: 42 }, { ...inline, audience: undefined }, { ...inline, consentText: undefined },
    { ...inline, consentText: 42 }, { ...inline, consentText: '' },
    { ...inline, consentText: undefined, consentTextPath: 'consent.txt' },
    { ...inline, consentTextPath: 'consent.txt' }]) {
    f.write(value)
    assert.deepEqual(f.packaged(), invalid)
  }
})

test('packaged configs require schema version 1 even when disabled', t => {
  const f = fixture(t)
  for (const enabled of [true, false]) {
    for (const schemaVersion of [undefined, 2, '1']) {
      f.write({ ...inline, enabled, schemaVersion })
      assert.deepEqual(f.packaged(), { config: null, reason: 'config_invalid' })
    }
  }
})

test('the 06 production placeholder stays disabled with the dev flag on', t => {
  const f = fixture(t)
  // Mirrors build/cloud-ai/production.json on codex/cloud-ai-embedded-config.
  f.write({
    schemaVersion: 1,
    enabled: false,
    auth0Domain: '',
    clientId: '',
    audience: '',
    apiBaseUrl: '',
    consentVersion: '',
    consentText: '',
    consentSha256: '',
  })
  assert.deepEqual(f.packaged(), { config: null, reason: 'disabled' })
})

test('packaged consent preserves whitespace, CRLF and UTF-8 bytes', t => {
  const f = fixture(t)
  f.write(inline)
  assert.deepEqual(f.packaged(), { config: expected, reason: null })
  for (const changedText of [consentText.trim(), consentText.replaceAll('\r\n', '\n')]) {
    f.write({ ...inline, consentSha256: sha256(changedText) })
    assert.deepEqual(f.packaged(), { config: null, reason: 'consent_hash_mismatch' })
  }
})

test('packaged consent includes an inline BOM in its digest', t => {
  const f = fixture(t)
  const textWithBom = '\uFEFF' + consentText
  f.write({ ...inline, consentText: textWithBom, consentSha256: sha256(textWithBom) })
  assert.deepEqual(f.packaged(), { config: { ...expected, consentText: textWithBom }, reason: null })
  f.write({ ...inline, consentText: textWithBom })
  assert.deepEqual(f.packaged(), { config: null, reason: 'consent_hash_mismatch' })
})

test('packaged consent requires 64 lowercase hexadecimal digest characters', t => {
  const f = fixture(t)
  for (const consentSha256 of [inline.consentSha256.toUpperCase(), 'f'.repeat(63), 'g'.repeat(64),
    inline.consentSha256 + '\n']) {
    f.write({ ...inline, consentSha256 })
    assert.deepEqual(f.packaged(), { config: null, reason: 'config_invalid' })
  }
})

test('packaged issuer is an exact HTTPS issuer built from a bare hostname', t => {
  const f = fixture(t)
  f.write({ ...inline, auth0Domain: 'AUTH.Example.Invalid' })
  assert.deepEqual(f.packaged(), { config: expected, reason: null })
  for (const auth0Domain of ['https://auth.example.invalid', 'auth.example.invalid/', 'auth.example.invalid/path',
    'auth.example.invalid:443', 'auth.example.invalid:9443', 'user@auth.example.invalid',
    'auth.example.invalid?query', 'auth.example.invalid#fragment', 'auth..example.invalid']) {
    f.write({ ...inline, auth0Domain })
    assert.deepEqual(f.packaged(), { config: null, reason: 'config_invalid' }, auth0Domain)
  }
})

test('packaged endpoints require HTTPS and refuse loopback', t => {
  const f = fixture(t)
  for (const apiBaseUrl of ['http://api.example.invalid/', 'https://localhost/', 'https://127.0.0.1:8040/',
    'https://127.0.0.2/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/']) {
    f.write({ ...inline, apiBaseUrl })
    assert.deepEqual(f.packaged(), { config: null, reason: 'config_invalid' }, apiBaseUrl)
  }
  f.write({ ...inline, auth0Domain: 'localhost' })
  assert.deepEqual(f.packaged(), { config: null, reason: 'config_invalid' })
})

test('dev config still uses the trimmed opt-in environment values', t => {
  const f = fixture(t)
  f.write(inline)
  const dev = { isPackaged: false, appRoot: f.appRoot }
  assert.deepEqual(loadDesktopCloudConfig({ ...dev, env: devEnv }), { reason: null, config: {
    issuer: 'https://dev-auth.example.invalid:9443/', clientId: 'dev-client', audience: 'urn:slipup:dev',
    apiOrigin: 'https://dev-api.example.invalid', consentVersion: 'dev-v1', consentText: 'Dev consent text.',
  } })
  for (const overrides of [{ SLIPUP_CLOUD_AI_ENABLED: 'false' }, { SLIPUP_CLOUD_AI_AUTH0_AUDIENCE: '' },
    { SLIPUP_CLOUD_AI_API_BASE_URL: 'https://127.0.0.1:8040' }]) {
    assert.deepEqual(loadDesktopCloudConfig({ ...dev, env: { ...devEnv, ...overrides } }), { config: null, reason: null })
  }
})
