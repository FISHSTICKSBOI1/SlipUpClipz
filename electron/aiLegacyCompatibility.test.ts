import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { STORE_LOCAL_AI_MESSAGE } from '../shared/storeEdition.js'
import { loadClips, saveClips } from '../src/lib/clipStorage.js'
import { captureGenerationRequest, generationAgainRequest } from '../src/lib/generationRequest.js'
import { AiWorkerController, aiOutputDirectoryFor, resolveAiRuntime } from './aiWorkerControl.js'

// v0.1.6 (bc5d61ba) installer layout and installed.json fields from aiComponentInstall.
const legacyFiles = {
  'python/python.exe': 'fixture executable, never launched',
  'models/whisper-tiny.en/config.json': '{}',
  'models/huggingface/hub/fixture': 'model cache placeholder',
  'NOTICES/THIRD-PARTY-NOTICES.txt': 'legacy notices',
  COMPLETE: 'ok\n',
  'installed.json': JSON.stringify({
    id: 'slipupclipz-qwen3-tts-0.6b-base',
    componentVersion: '1',
    model: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
    sha256: '2071d24d71b8344974294ec338d33187c1ce968342882c87e4904013183ed2af',
    archiveName: 'SlipUpClipz-AI-0.1.6.tar',
  }, null, 2),
}

function referenceWav(): Uint8Array {
  const wav = Buffer.alloc(44 + 24_000 * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24_000, 24)
  wav.writeUInt32LE(48_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  return new Uint8Array(wav)
}

test('a v0.1.6 profile can reuse its Local AI install and saved clips through IPC', { timeout: 15_000 }, async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'slipup-legacy-ai-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.resolve(import.meta.dirname, '..')
  const roaming = path.join(root, 'Roaming')
  const profile = path.join(roaming, 'SlipUpClipz')
  const resources = path.join(root, 'resources')
  const local = path.join(root, 'Local', 'SlipUpClipz')
  const install = path.join(local, 'ai-runtime')
  const writeFixture = (file: string, data: string | Uint8Array) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  for (const [file, contents] of Object.entries(legacyFiles)) {
    writeFixture(path.join(install, file), contents)
  }
  writeFixture(path.join(resources, 'ai-component-pin.json'), readFileSync(path.join(repo, 'shared', 'aiComponentPin.json')))
  const runtime = resolveAiRuntime(repo, {
    packaged: true, resourcesPath: resources, componentRoot: install, logDir: path.join(local, 'ai-logs'),
  })
  assert.equal(runtime.source, 'component')
  assert.equal(runtime.pythonPath, path.join(install, 'python', 'python.exe'))
  const outputDir = aiOutputDirectoryFor(runtime)

  // Historical settings and clipStorage used separate stores. Speaker consent
  // was dialog state passed as request.consent, with no persisted consent key.
  const legacySettings = { voiceEffectsEnabled: true, voicePreset: 'custom', voicePitch: -3, voiceOutputGain: 2 }
  const settingsFile = path.join(profile, 'slipupclipz.json')
  writeFixture(settingsFile, JSON.stringify({ settings: legacySettings }))
  const referenceClip = { id: 'saved-reference', name: 'Door line', createdAt: 1, durationMs: 1000, hasAudio: true, mimeType: 'audio/wav' }
  const generatedClip = {
    id: 'saved-take', name: 'Saved take', createdAt: 2, durationMs: 1000,
    hasAudio: true, mimeType: 'audio/wav', source: 'imported', originalFileName: 'Saved take.wav',
    importFingerprint: 'legacy-fingerprint', aiGenerated: true, hotkey: 'Ctrl+Shift+2',
  }
  const clips = [generatedClip, referenceClip]
  const clipKey = 'slipupclipz-clip-library'
  const storage = new Map([[clipKey, JSON.stringify(clips)]])
  const setProperty = (object: object, name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(object, name)
    Object.defineProperty(object, name, { configurable: true, value })
    t.after(() => {
      if (original) Object.defineProperty(object, name, original)
      else Reflect.deleteProperty(object, name)
    })
  }
  setProperty(globalThis, 'localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  setProperty(process, 'resourcesPath', resources)
  setProperty(process, 'windowsStore', false)

  const wav = referenceWav()
  const orphan = 'tmp-72f30d51-8aad-4550-9d37-c507b5606da2-0123456789abcdef0123456789abcdef.wav'
  const recent = 'tmp-c58b85a4-90b1-45d1-9b09-1a7ab75eb826-0123456789abcdef0123456789abcdef.wav'
  const savedFiles = ['reference.wav', 'a'.repeat(32) + '.wav', 'compare-20260101.wav']
  for (const file of [orphan, recent, ...savedFiles]) writeFixture(path.join(outputDir, file), wav)
  const old = new Date(Date.now() - 20 * 60_000)
  for (const file of [orphan, ...savedFiles]) utimesSync(path.join(outputDir, file), old, old)
  const snapshotInstall = () => readdirSync(install, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name)
      return {
        path: path.relative(install, file),
        bytes: entry.isFile() ? readFileSync(file) : null,
        mtime: statSync(file).mtimeMs,
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
  const before = snapshotInstall()

  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const event = { sender: { id: 1 } }
  const invoke = async (name: string, input?: unknown) => {
    const handler = handlers.get(name)
    assert.ok(handler, name)
    return handler(event, input)
  }
  const ipcMain = {
    handle: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
    on: t.mock.fn(),
  }
  const app = {
    isPackaged: true,
    getVersion: () => '0.1.6',
    getPath: (name: string) => {
      if (name === 'appData') return roaming
      if (name === 'userData') return profile
      assert.fail(`Unexpected Electron path lookup: ${name}`)
    },
  }
  t.mock.module('electron', {
    defaultExport: { app, ipcMain },
    namedExports: { app, ipcMain, dialog: {} },
  })
  const revalidate = t.mock.fn(async () => assert.fail('An installed runtime must not be downloaded again'))
  t.mock.module('./license.ts', { namedExports: {
    currentLicenseSnapshot: () => ({ access: 'license', isPro: true }),
    isProLicense: () => true,
    revalidateStoredLicenseBeforeDownload: revalidate,
  } })

  // Run the real startup cleanup helper at the fake engine's spawn boundary.
  const spawn = t.mock.fn(() => {
    const python = process.env.AI_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3')
    const removed = execFileSync(python, ['-B', '-c',
      'import sys; from pathlib import Path; from server_temp_outputs import recover_orphan_session_temps; print(recover_orphan_session_temps(Path(sys.argv[1])))',
      outputDir,
    ], { cwd: path.join(repo, 'ai'), encoding: 'utf8', timeout: 10_000 })
    assert.equal(removed.trim(), `['${orphan}']`)
    let finish!: (code: number) => void
    const exited = new Promise<number>((resolve) => { finish = resolve })
    return { pid: undefined, exited, kill: () => finish(0) }
  })
  const worker = new AiWorkerController({
    canStart: () => existsSync(runtime.pythonPath),
    portBusy: async () => false,
    probe: async () => ({ state: 'ready', model: 'Qwen3-TTS-0.6B' }),
    waitForReadyLine: false,
    spawn,
  })
  t.after(() => worker.shutdown())
  const activate = t.mock.fn(async () => assert.fail('The existing runtime must not be replaced'))
  t.mock.module('./aiWorker.ts', { namedExports: {
    getAiWorker: () => worker,
    getAiOutputDirectory: () => outputDir,
    replaceAiWorkerRuntime: activate,
  } })
  const fetch = t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:8765/generate-from-clip')
    assert.ok(init?.body instanceof FormData)
    assert.equal(init.body.get('ref_text'), 'I am by the door.')
    assert.equal(init.body.get('text'), 'Say this next.')
    assert.equal(init.body.get('temporary'), '1')
    const audio = init.body.get('reference_audio')
    assert.ok(audio instanceof Blob)
    assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), wav)
    return new Response(wav, { headers: { 'content-type': 'audio/wav' } })
  })

  const { getSettings } = await import('./store.js')
  const { applySettingsPatch } = await import('./settings.js')
  const { registerAiVoiceIpc } = await import('./aiVoice.js')
  const { registerAiComponentIpc } = await import('./aiComponentIpc.js')
  const window = { isDestroyed: () => false, webContents: { id: 1, send: t.mock.fn() } } as unknown as BrowserWindow
  registerAiComponentIpc(() => window)
  registerAiVoiceIpc(() => window)
  assert.partialDeepStrictEqual(await invoke('ai-component:getState'), {
    status: 'installed', runtime: 'ready', distribution: 'website', canDownload: false, canChooseFile: false,
    progressPercent: null, stage: null, error: null, updateAvailable: false,
  })
  assert.deepEqual(await invoke('ai-component:download'), { ok: true })
  assert.deepEqual(await invoke('ai:health'), { ready: true })

  assert.partialDeepStrictEqual(getSettings(), legacySettings)
  applySettingsPatch({ voiceBass: 4 })
  const persisted = JSON.parse(readFileSync(settingsFile, 'utf8'))
  assert.partialDeepStrictEqual(persisted.settings, { ...legacySettings, voiceBass: 4 })
  const loaded = loadClips()
  assert.deepEqual(loaded, clips)
  saveClips(loaded)
  assert.deepEqual(JSON.parse(storage.get(clipKey)!), clips)

  const reference = loaded.find((clip) => clip.id === referenceClip.id)
  assert.ok(reference)
  const snapshot = captureGenerationRequest({
    clipId: reference.id, referenceSource: wav, referenceWav: wav,
    referenceTranscript: 'I am by the door.', targetText: 'Say this next.',
    startSec: 0, endSec: reference.durationMs / 1000,
  })
  const request = generationAgainRequest(snapshot, wav)
  assert.ok(request.ok)
  await assert.rejects(invoke('ai:generate', { ...request, consent: false }), /Speaker permission is required/)
  assert.equal(spawn.mock.callCount(), 0)
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(await invoke('ai:generate', { ...request, consent: true }), wav)
  assert.equal(existsSync(path.join(outputDir, orphan)), false)
  for (const file of [recent, ...savedFiles]) {
    assert.deepEqual(new Uint8Array(readFileSync(path.join(outputDir, file))), wav)
  }

  Object.defineProperty(process, 'windowsStore', { configurable: true, value: true })
  assert.partialDeepStrictEqual(await invoke('ai-component:getState'), {
    status: 'missing', distribution: 'microsoft-store', canDownload: false, canChooseFile: false,
  })
  assert.deepEqual(await invoke('ai-component:download'), { ok: false, error: STORE_LOCAL_AI_MESSAGE })
  assert.deepEqual(await invoke('ai:health'), { ready: false, message: STORE_LOCAL_AI_MESSAGE })
  await assert.rejects(invoke('ai:generate', { ...request, consent: true }), { message: STORE_LOCAL_AI_MESSAGE })
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(revalidate.mock.callCount(), 0)
  assert.equal(activate.mock.callCount(), 0)
  assert.deepEqual(snapshotInstall(), before)
})
