import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, posix } from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { CLOUD_AI_DOCUMENT, CLOUD_AI_WINDOW_FLAG } from './cloudAiBridge.ts'

const nodeRequire = createRequire(import.meta.url)
const builtins = ['node:crypto', 'node:fs', 'node:fs/promises', 'node:http', 'node:https', 'node:path', 'node:stream']
const cloudInputs = [
  'cloudAiWindow', 'cloudAiBridge', 'cloudAiAuth', 'cloudAiClient', 'cloudAiConfig',
  'cloudAiHttps', 'cloudAiIpc', 'cloudAiRecovery', 'cloudAiStorage',
].map(name => `electron/${name}.ts`)
const documentAssets = ['html', 'css', 'js'].map(ext => `src/components/cloud/window.${ext}`)

async function bundle(entry: string, allowedInputs: string[]) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, metafile: true, platform: 'node',
    tsconfigRaw: {},
    plugins: [{
      name: 'isolated-desktop-modules',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, args => {
          if (['electron', ...builtins].includes(args.path)) return { path: args.path, external: true }
          const requested = posix.join(dirname(args.importer).replaceAll('\\', '/'), args.path)
          const path = requested.endsWith('?raw') ? requested.slice(0, -4) : requested.replace(/\.js$/, '.ts')
          assert.ok(allowedInputs.includes(path), `Unexpected dependency: ${args.path}`)
          return { path, namespace: 'desktop' }
        })
        builder.onLoad({ filter: /.*/, namespace: 'desktop' }, async args => ({
          contents: await readFile(args.path, 'utf8'),
          loader: args.path.endsWith('.ts') ? 'ts' : 'text',
        }))
      },
    }],
  })
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dependency of output.imports) {
      assert.ok(['electron', ...builtins].includes(dependency.path), `Unexpected import: ${dependency.path}`)
    }
  }
  return result.outputFiles[0].text
}

function evaluate(code: string, electron: object, globals: object, fakeFiles?: object) {
  const module = { exports: {} }
  runInNewContext(code, {
    module, AbortController, TextDecoder, URL, Buffer, console: { warn: () => {} }, ...globals,
    require(name: string) {
      if (name === 'electron') return electron
      if (name === 'node:fs' && fakeFiles) return fakeFiles
      assert.ok(builtins.includes(name), `Unexpected require: ${name}`)
      if (name === 'node:http' || name === 'node:https') return {}
      return nodeRequire(name)
    },
  })
  return module.exports
}

test('production Cloud startup has no local AI, child process or GPU dependency and fails closed without a valid packaged file', async () => {
  const code = await bundle('electron/cloudAiWindow.ts', [...cloudInputs, ...documentAssets, 'shared/aiReference.ts'])
  const env = {
    SLIPUP_CLOUD_AI_ENABLED: 'true',
    SLIPUP_CLOUD_AI_AUTH0_DOMAIN: 'auth.dev.invalid',
    SLIPUP_CLOUD_AI_AUTH0_CLIENT_ID: 'dev-client',
    SLIPUP_CLOUD_AI_AUTH0_AUDIENCE: 'urn:dev',
    SLIPUP_CLOUD_AI_API_BASE_URL: 'https://api.dev.invalid/',
    SLIPUP_CLOUD_AI_CONSENT_VERSION: 'dev',
    SLIPUP_CLOUD_AI_CONSENT_TEXT: 'Dev terms',
  }
  const consentText = 'Production terms'
  const valid = {
    schemaVersion: 1, enabled: true, auth0Domain: 'auth.example.invalid', clientId: 'client',
    audience: 'urn:example', apiBaseUrl: 'https://api.example.invalid/', consentVersion: 'v1',
    consentText, consentSha256: createHash('sha256').update(consentText).digest('hex'),
  }
  for (const [label, productionFile, enabled] of [
    ['disabled placeholder', JSON.stringify({ schemaVersion: 1, enabled: false }), false],
    ['missing file', null, false],
    ['invalid JSON', '{"enabled":', false],
    ['invalid schema', JSON.stringify({ ...valid, consentSha256: 'incorrect' }), false],
    ['valid config', JSON.stringify(valid), true],
  ] as const) {
    const calls: string[] = []
    const electron = {
      app: { isPackaged: true, getAppPath: () => process.cwd(), getPath: () => process.cwd(), once: () => {} },
      ipcMain: { handle: (channel: string) => calls.push(channel) },
      protocol: { registerSchemesAsPrivileged: () => calls.push('scheme') },
      session: { fromPartition: () => ({
        setPermissionCheckHandler: () => {}, setPermissionRequestHandler: () => {},
        protocol: { handle: () => calls.push('document') },
      }) },
      shell: {}, safeStorage: {}, Menu: { getApplicationMenu: () => null },
    }
    const packagedEnv = new Proxy({ ...env, SLIPUP_CLOUD_AI_DEV_SESSION: '1',
      SLIPUP_CLOUD_DESKTOP_DEV_READY: '{"baseUrl":"https://127.0.0.1:9443","caPath":"unused","tokenKeyPath":"unused"}',
    }, { get() { throw new Error('Packaged Cloud startup accessed the environment') } })
    const { prepareCloudAiWindow } = evaluate(code, electron, { process: { env: packagedEnv } }, {
      readFileSync(path: string) {
        assert.match(path, /build[\\/]cloud-ai[\\/]production\.json$/)
        if (productionFile === null) throw Object.assign(new Error('Missing fixture'), { code: 'ENOENT' })
        return Buffer.from(productionFile)
      },
    }) as { prepareCloudAiWindow: (getMainWindow: () => null, preload: string) => (() => void) | null }
    const install = prepareCloudAiWindow(() => null, 'preload.mjs')
    if (!enabled) assert.equal(install, null, label)
    else assert.equal(typeof install, 'function')
    install?.()
    assert.deepEqual(calls, enabled ? ['scheme', 'document', ...[
      'sign-in', 'sign-out', 'status', 'balance', 'consent', 'submit', 'cancel', 'audio',
    ].map(channel => 'cloud-ai:' + channel)] : [], label)
  }
})

test('preload isolates Cloud, Local and Store distribution across window contexts', async () => {
  const code = await bundle('electron/preload.ts', ['electron/preload.ts', 'electron/cloudAiBridge.ts', 'shared/updateChannel.ts'])
  function preload(argv: string[], href: string, isMainFrame: boolean, windowsStore: boolean, execPath: string) {
    const exposed = new Map<string, Record<string, unknown>>()
    const invoked: string[] = []
    evaluate(code, {
      contextBridge: { exposeInMainWorld: (key: string, value: Record<string, unknown>) => exposed.set(key, value) },
      ipcRenderer: { invoke: (channel: string) => invoked.push(channel) },
    }, { process: { argv, isMainFrame, windowsStore, execPath, platform: 'win32' }, location: { href } })
    return { exposed, invoked }
  }
  const website = 'C:\\Program Files\\SlipUpClipz\\SlipUpClipz.exe'
  const store = 'C:\\Program Files\\WindowsApps\\SlipUpClipzLLC.SlipUpClipz_1.0.6.0_x64__z6z50n1zy6nqj\\SlipUpClipz.exe'
  const cloud = preload([CLOUD_AI_WINDOW_FLAG], CLOUD_AI_DOCUMENT, true, false, website)
  assert.deepEqual([...cloud.exposed.keys()], ['cloudAI'])
  assert.ok(!('ai' in cloud.exposed.get('cloudAI')!) && !('token' in cloud.exposed.get('cloudAI')!))
  const bridge = cloud.exposed.get('cloudAI') as Record<string, (...args: unknown[]) => unknown>
  for (const method of Object.values(bridge)) method()
  assert.ok(cloud.invoked.length > 0 && cloud.invoked.every(channel => channel.startsWith('cloud-ai:')))
  assert.equal(preload([CLOUD_AI_WINDOW_FLAG], CLOUD_AI_DOCUMENT, false, false, website).exposed.size, 0)
  assert.equal(preload([CLOUD_AI_WINDOW_FLAG], 'file:///app/index.html', true, false, website).exposed.size, 0)
  for (const [windowsStore, path, distribution] of [
    [true, website, 'microsoft-store'], [false, store, 'microsoft-store'], [false, website, 'website'],
  ] as const) {
    const local = preload([], 'file:///app/index.html', true, windowsStore, path)
    assert.deepEqual([...local.exposed.keys()], ['electronAPI'])
    const api = local.exposed.get('electronAPI')!
    assert.equal(api.distribution, distribution)
    assert.equal('cloudAI' in api, false)
    const ai = api.ai as { health: () => unknown }
    ai.health()
    assert.deepEqual(local.invoked, ['ai:health'])
  }
})
