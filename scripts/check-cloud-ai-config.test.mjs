import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { validate } from './check-cloud-ai-config.mjs'

const checkerPath = fileURLToPath(new URL('./check-cloud-ai-config.mjs', import.meta.url))
const placeholderPath = new URL('../build/cloud-ai/production.json', import.meta.url)

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

const consentText = '  Cloud AI may process clips.\r\nI agree. 🎬  \n'
const validConfig = {
  schemaVersion: 1,
  enabled: true,
  auth0Domain: 'tenant.example.com',
  clientId: 'Desktop_Client-1',
  audience: 'https://api.example.com',
  apiBaseUrl: 'https://api.example.com/v1',
  consentVersion: '1',
  consentText,
  consentSha256: sha256(consentText),
}

test('the disabled production placeholder passes', () => {
  const placeholder = JSON.parse(readFileSync(placeholderPath, 'utf8'))
  assert.equal(placeholder.enabled, false)
  assert.deepEqual(validate(placeholder), [])
})

test('enabled config passes with a bare Auth0 hostname or an HTTPS origin', () => {
  assert.deepEqual(validate(validConfig), [])
  assert.deepEqual(validate({ ...validConfig, auth0Domain: 'https://tenant.example.com/' }), [])
})

test('rejects an HTTP API base URL', () => {
  const errors = validate({ ...validConfig, apiBaseUrl: 'http://api.example.com/v1' })
  assert.match(errors.join('\n'), /apiBaseUrl must use HTTPS/)
})

test('rejects local and test hosts in both endpoints', () => {
  for (const host of ['localhost', 'localhost.', '127.2.3.4', '[::1]', 'api.local', 'api.test.']) {
    const apiErrors = validate({ ...validConfig, apiBaseUrl: `https://${host}/v1` })
    const authErrors = validate({ ...validConfig, auth0Domain: host })
    assert.match(apiErrors.join('\n'), /apiBaseUrl.*production host/, host)
    assert.match(authErrors.join('\n'), /auth0Domain.*production host/, host)
  }
})

test('rejects URL credentials and an Auth0 URL with a path', () => {
  const errors = validate({
    ...validConfig,
    apiBaseUrl: 'https://user:password@api.example.com/v1',
    auth0Domain: 'https://tenant.example.com/login',
  }).join('\n')
  assert.match(errors, /apiBaseUrl.*credentials/)
  assert.match(errors, /auth0Domain.*HTTPS origin/)
})

test('rejects HTTP strings in enabled consent text even with a matching hash', () => {
  const text = 'Read more at http://example.com/consent.'
  const errors = validate({ ...validConfig, consentText: text, consentSha256: sha256(text) })
  assert.match(errors.join('\n'), /http:\/\/ strings/)
})

test('rejects a consent hash mismatch', () => {
  const errors = validate({ ...validConfig, consentSha256: '0'.repeat(64) })
  assert.match(errors.join('\n'), /consentSha256 does not match/)
})

test('rejects the hash of trimmed consent text', () => {
  const errors = validate({ ...validConfig, consentSha256: sha256(consentText.trim()) })
  assert.match(errors.join('\n'), /consentSha256 does not match/)
})

test('rejects unknown keys in both enabled and disabled configs', () => {
  for (const enabled of [true, false]) {
    const errors = validate({ ...validConfig, enabled, extra: true })
    assert.match(errors.join('\n'), /Unknown key "extra"/)
  }
})

test('rejects a bad client ID', () => {
  const errors = validate({ ...validConfig, clientId: 'invalid.client/id' })
  assert.match(errors.join('\n'), /clientId/)
})

test('the CLI reads the default production config', () => {
  const result = spawnSync(process.execPath, [checkerPath], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^Cloud AI disabled in this build$/m)
})

test('both release entry points call the Cloud AI config checker', () => {
  for (const script of ['preflight-release.mjs', 'package-msix.mjs']) {
    const source = readFileSync(new URL(script, import.meta.url), 'utf8')
    const cloudCheck = source.match(/^ *(await import\('\.\/check-cloud-ai-config\.mjs'\)\.then\(\(\{ checkCloudAiConfig \}\) => checkCloudAiConfig\(\)\))/m)
    assert.ok(cloudCheck, script)
    if (script === 'package-msix.mjs') {
      const builderCall = source.match(/const pack = spawnSync\(\s*process\.execPath,\s*\[electronBuilderCli,/)
      assert.ok(builderCall && cloudCheck.index < builderCall.index, 'Cloud AI check must precede electron-builder')
    }
  }
})

test('the CLI rejects invalid JSON at the supplied path', () => {
  const result = spawnSync(process.execPath, [checkerPath, checkerPath], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /Config must be valid JSON/)
})
