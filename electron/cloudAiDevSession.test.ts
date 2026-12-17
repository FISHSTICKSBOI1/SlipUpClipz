import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createLoopbackTestCert } from '../tests/cloud-ai/tls-test-certs.cjs'
import { loadDesktopCloudConfig } from './cloudAiConfig.ts'
import { loadCloudAiDevSession } from './cloudAiDevSession.ts'
import { registerProductionCloudAiIpc } from './cloudAiIpc.ts'

test('packaged startup ignores dev env and retains the production config result', () => {
  const env = new Proxy({
    SLIPUP_CLOUD_AI_DEV_SESSION: '1',
    SLIPUP_CLOUD_DESKTOP_DEV_READY: '{"baseUrl":"https://127.0.0.1:9443","caPath":"unused","tokenKeyPath":"unused"}',
  }, { get() { throw new Error('packaged loader read the environment') } })
  assert.equal(loadCloudAiDevSession(true, env), null)
  assert.deepEqual(loadDesktopCloudConfig({ isPackaged: true, appRoot: process.cwd(), env }),
    loadDesktopCloudConfig({ isPackaged: true, appRoot: process.cwd(), env: {} }))
})

test('unpackaged startup requires the explicit flag', () => {
  assert.equal(loadCloudAiDevSession(false, { SLIPUP_CLOUD_DESKTOP_DEV_READY: 'invalid' }), null)
})

test('dev session refuses external origins and missing CA pins', () => {
  for (const baseUrl of ['https://example.com:9443', 'https://127.0.0.1:9443']) {
    assert.throws(() => loadCloudAiDevSession(false, {
      SLIPUP_CLOUD_AI_DEV_SESSION: '1',
      SLIPUP_CLOUD_DESKTOP_DEV_READY: JSON.stringify({ baseUrl, tokenKeyPath: 'unused' }),
    }), /cloud_dev_session_invalid/)
  }
})

test('dev bearer stays behind the Cloud session IPC even for the authorized frame', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'slipup-dev-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const caPath = join(dir, 'ca.pem')
  const tokenKeyPath = join(dir, 'key.json')
  writeFileSync(caPath, createLoopbackTestCert().caPem)
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  writeFileSync(tokenKeyPath, JSON.stringify({
    issuer: 'urn:slipupclipz:cloud-ai:local', privateKey: privateKey.export({ format: 'jwk' }),
  }))
  const dev = loadCloudAiDevSession(false, {
    SLIPUP_CLOUD_AI_DEV_SESSION: '1',
    SLIPUP_CLOUD_DESKTOP_DEV_READY: JSON.stringify({ baseUrl: 'https://127.0.0.1:9443', caPath, tokenKeyPath }),
  })
  assert.ok(dev)
  const auth = dev.createAuth(() => {})
  assert.match((await auth.session())!.token, /^[-\w]+\.[-\w]+\.[-\w]+$/)
  const expectedDocument = 'slipup-cloud://desktop/'
  const frame = { url: expectedDocument }
  const sender = { mainFrame: frame }
  type Handler = Parameters<Parameters<typeof registerProductionCloudAiIpc>[0]>[1]
  const handlers = new Map<string, Handler>()
  registerProductionCloudAiIpc((name, handler) => { handlers.set(name, handler) }, {
    ...auth, ...dev.config, expectedDocument, getSender: () => sender,
    client: {} as never, pickReference: async () => null,
  })
  const view = await handlers.get('cloud-ai:status')!({ sender, senderFrame: frame }, { action: 'session' })
  assert.deepEqual(view, { ok: true, value: {
    signedIn: true, consentText: dev.config.consentText, consentVersion: dev.config.consentVersion,
  } })
})
