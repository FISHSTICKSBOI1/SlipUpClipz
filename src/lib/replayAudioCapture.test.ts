import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acquireReplayCaptureStream } from './replayAudioCapture'

test('replay requests raw audio for microphone, virtual device and Windows loopback', async t => {
  const requests: { kind: string; constraints: unknown }[] = []
  const track = { label: 'Test audio', readyState: 'live', enabled: true,
    getSettings: () => ({ deviceId: 'selected' }) }
  const video = { stop: t.mock.fn() }
  const stream = { getAudioTracks: () => [track], getVideoTracks: () => [video], removeTrack: t.mock.fn() }
  const globals = {
    navigator: { mediaDevices: {
      async getUserMedia(constraints: MediaStreamConstraints) {
        requests.push({ kind: 'input', constraints })
        return stream
      },
      async getDisplayMedia(constraints: DisplayMediaStreamOptions) {
        requests.push({ kind: 'display', constraints })
        return stream
      },
    } },
    window: { electronAPI: { isElectron: true, systemAudio: {
      getCapabilities: async () => ({ loopbackSupported: true, platform: 'win32' }),
      enableLoopback: async () => {},
      disableLoopback: async () => {},
    } } },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }

  for (const source of ['microphone', 'virtual', 'system'] as const) {
    await acquireReplayCaptureStream({ source, audioInputDeviceId: 'selected', virtualAudioInputDeviceId: 'selected' })
  }
  const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
  const selected = { audio: { ...raw, deviceId: { exact: 'selected' } } }
  assert.deepEqual(requests, [
    { kind: 'input', constraints: selected },
    { kind: 'input', constraints: selected },
    { kind: 'display', constraints: { video: true, audio: raw } },
  ])
  assert.equal(video.stop.mock.callCount(), 1)
  assert.deepEqual(stream.removeTrack.mock.calls[0].arguments, [video])
})
