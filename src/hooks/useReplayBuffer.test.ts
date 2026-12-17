import assert from 'node:assert/strict'
import { test } from 'node:test'
import { useReplayBufferWithDependencies } from './useReplayBufferWithDependencies'

test('Stop discards pending capture, manual Start clears restart, and old track events are ignored', async t => {
  type Capture = { stream: MediaStream; label: string }
  const pending: ((capture: Capture) => void)[] = []
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  const effects: (() => void | (() => void))[] = []
  const audioGraphStarted = t.mock.fn()
  const globals = {
    navigator: { mediaDevices: { getUserMedia() {} } },
    window: {
      setTimeout(action: () => void) { timers.set(++nextTimer, action); return nextTimer },
      clearTimeout(id: number) { timers.delete(id) },
      setInterval() { return 1 },
      clearInterval() {},
    },
    AudioContext: class {
      constructor() { audioGraphStarted() }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {} } }
      createGain() { return { connect() {}, disconnect() {}, gain: { value: 1 } } }
      resume() {}
      close() {}
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  function trackFixture() {
    const track = new EventTarget()
    const stop = t.mock.fn()
    Object.assign(track, { readyState: 'live', getSettings: () => ({}), stop })
    const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream
    return { stream, label: 'Synthetic input', stop, ended: () => track.dispatchEvent(new Event('ended')) }
  }
  const replay = useReplayBufferWithDependencies(
    { source: 'virtual', virtualAudioInputDeviceId: null, audioInputDeviceId: null },
    {
      useState: <T,>(value?: T | (() => T)) => [typeof value === 'function' ? (value as () => T)() : value, () => {}],
      useRef: (current: unknown) => ({ current }),
      useEffect: (effect: typeof effects[number]) => { effects.push(effect) },
      useCallback: <T,>(callback: T) => callback,
      acquireReplayCaptureStream: () => new Promise<Capture>(resolve => pending.push(resolve)),
      acquireMicrophoneStream: () => assert.fail('Unexpected microphone capture'),
      queryMicrophonePermission: () => assert.fail('Unexpected permission query'),
      getMicrophoneErrorMessage: error => { throw error },
      releaseSystemAudioCapture: () => assert.fail('Unexpected system capture release'),
      bindHearMyselfToDevice: () => assert.fail('Unexpected microphone monitor binding'),
    } as Parameters<typeof useReplayBufferWithDependencies>[1],
  )
  const cleanup = effects[0]()
  assert.equal(pending.length, 1)
  const first = trackFixture()
  replay.stopListening()
  pending[0](first)
  await Promise.resolve()
  assert.equal(first.stop.mock.callCount(), 1)
  assert.equal(audioGraphStarted.mock.callCount(), 0)

  const second = trackFixture()
  const start = replay.startListening()
  pending[1](second)
  assert.equal(await start, true)
  second.ended()
  assert.equal(timers.size, 1)
  const manualStart = replay.startListening()
  assert.equal(timers.size, 0)
  const replacement = trackFixture()
  pending[2](replacement)
  assert.equal(await manualStart, true)
  second.ended()
  assert.equal(timers.size, 0)
  assert.equal(replacement.stop.mock.callCount(), 0)
  assert.equal(pending.length, 3)
  cleanup?.()
})
