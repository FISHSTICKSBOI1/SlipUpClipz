import assert from 'node:assert/strict'
import { mock, test, type TestContext } from 'node:test'
import type { ReplayCaptureConfig } from './useReplayBuffer'

type Effect = () => void | (() => void)

function hookRunner() {
  const slots: { value?: unknown; inputs?: readonly unknown[]; cleanup?: ReturnType<Effect> }[] = []
  let index = 0
  const effects: (() => void)[] = []
  const slot = () => (slots[index++] ??= {})
  return {
    useState(initial: unknown) {
      const entry = slot()
      if (!('value' in entry)) entry.value = initial
      return [entry.value, (value: unknown) => { entry.value = value }]
    },
    useRef(current: unknown) {
      const entry = slot()
      return (entry.value ??= { current })
    },
    useCallback<T>(callback: T, inputs: readonly unknown[]) {
      const entry = slot()
      if (!entry.inputs || inputs.some((input, at) => !Object.is(input, entry.inputs![at]))) {
        entry.value = callback
        entry.inputs = inputs
      }
      return entry.value
    },
    useEffect(effect: Effect, inputs: readonly unknown[]) {
      const entry = slot()
      if (!entry.inputs || inputs.some((input, at) => !Object.is(input, entry.inputs![at]))) {
        entry.inputs = inputs
        effects.push(() => { entry.cleanup?.(); entry.cleanup = effect() })
      }
    },
    render<T>(hook: () => T) {
      index = 0
      const result = hook()
      for (const effect of effects.splice(0)) effect()
      return result
    },
    unmount() {
      for (const entry of slots) {
        entry.cleanup?.()
        entry.cleanup = undefined
      }
    },
  }
}

// Run with Node's --experimental-test-module-mocks to exercise the combined hook.
let runner: ReturnType<typeof hookRunner>
mock.module('react', { namedExports: {
  useState: (initial: unknown) => runner.useState(initial),
  useRef: (initial: unknown) => runner.useRef(initial),
  useCallback: (callback: unknown, inputs: readonly unknown[]) => runner.useCallback(callback, inputs),
  useEffect: (effect: Effect, inputs: readonly unknown[]) => runner.useEffect(effect, inputs),
} })
const { useReplayBuffer } = await import('./useReplayBuffer')

type Block = { channels: Float32Array[]; startFrame: number }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

function fixture(t: TestContext, load = async () => {}) {
  const hooks = runner = hookRunner()
  t.after(hooks.unmount)
  const timers = new Set<() => void>()
  const tracks: ReturnType<typeof openTrack>[] = []
  const nodes: ReplayNode[] = []
  const addModule = t.mock.fn(async (_url: string) => load())
  const closeContext = t.mock.fn(async () => {})
  const graphNode = { connect() {}, disconnect() {} }

  function openTrack() {
    return Object.assign(new EventTarget(), {
      label: 'Test input', readyState: 'live', enabled: true,
      getSettings: () => ({ deviceId: 'test-input' }), stop: t.mock.fn(),
    })
  }

  class ReplayNode {
    port = { onmessage: null as ((event: MessageEvent<Block>) => void) | null, close: t.mock.fn() }
    name: string
    options: AudioWorkletNodeOptions
    constructor(_context: AudioContext, name: string, options: AudioWorkletNodeOptions) {
      this.name = name
      this.options = options
      nodes.push(this)
    }
    connect() {}
    disconnect() {}
  }

  const globals = {
    navigator: { mediaDevices: {
      async getUserMedia() {
        const track = openTrack()
        tracks.push(track)
        return { getAudioTracks: () => [track], getTracks: () => [track] }
      },
    } },
    window: {
      location: { href: 'file:///C:/SlipUpClipz/resources/app.asar/dist/index.html' },
      setTimeout(action: () => void) { timers.add(action); return action },
      clearTimeout(action: () => void) { timers.delete(action) },
      setInterval() { return 1 },
      clearInterval() {},
    },
    AudioContext: class {
      sampleRate = 48_000
      audioWorklet = { addModule }
      createMediaStreamSource() { return graphNode }
      createGain() { return { ...graphNode, gain: { value: 1 } } }
      async resume() {}
      close = closeContext
    },
    AudioWorkletNode: ReplayNode,
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }

  const render = (source: ReplayCaptureConfig['source'] = 'microphone') => hooks.render(() => useReplayBuffer({
    source, audioInputDeviceId: 'test-input', virtualAudioInputDeviceId: 'test-input',
  }))
  return { render, unmount: hooks.unmount, timers, tracks, nodes, addModule, closeContext }
}

test('Stop closes a pending worklet and only the newer Start can listen', async t => {
  const pending: (() => void)[] = []
  const replay = fixture(t, () => new Promise<void>(resolve => pending.push(resolve)))
  const initial = replay.render()
  await flush()
  assert.equal(replay.render().isRequestingMic, true)
  assert.deepEqual(replay.addModule.mock.calls[0].arguments, [
    'file:///C:/SlipUpClipz/resources/app.asar/dist/worklets/replay-capture-processor.js',
  ])

  initial.stopListening()
  assert.equal(replay.render().isRequestingMic, false)
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  const newer = initial.startListening()
  await flush()
  pending[0]()
  await flush()
  assert.equal(replay.nodes.length, 0)
  assert.equal(replay.render().isListening, false)
  assert.equal(replay.render().isRequestingMic, true)

  pending[1]()
  assert.equal(await newer, true)
  assert.equal(replay.render().isListening, true)
  assert.equal(replay.nodes[0].name, 'replay-capture-processor')
  assert.deepEqual(replay.nodes[0].options, {
    channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers', outputChannelCount: [1],
  })
})

test('changing source and unmounting discard both pending worklets', async t => {
  const pending: (() => void)[] = []
  const replay = fixture(t, () => new Promise<void>(resolve => pending.push(resolve)))
  replay.render()
  await flush()
  replay.render('virtual')
  await flush()
  pending[0]()
  await flush()
  assert.equal(replay.render('virtual').isRequestingMic, true)
  replay.unmount()
  pending[1]()
  await flush()

  assert.equal(replay.nodes.length, 0)
  assert.equal(replay.closeContext.mock.callCount(), 2)
  assert.deepEqual(replay.tracks.map(track => track.stop.mock.callCount()), [1, 1])
})

test('a rejected worklet load reports a recorder error and releases capture', async t => {
  const replay = fixture(t, async () => { throw new Error('Module request failed') })
  replay.render()
  await flush()
  const state = replay.render()
  assert.equal(state.error, 'Could not load the replay audio recorder. Restart the app and try again.')
  assert.equal(state.isRequestingMic, false)
  assert.equal(state.isListening, false)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)
})

test('an unanswered worklet load times out at ten seconds and a late load stays stopped', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let finish!: () => void
  const replay = fixture(t, () => new Promise<void>(resolve => { finish = resolve }))
  replay.render()
  await flush()
  t.mock.timers.tick(9_999)
  assert.equal(replay.render().isRequestingMic, true)
  t.mock.timers.tick(1)
  await flush()
  assert.match(replay.render().error ?? '', /Could not load the replay audio recorder/)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)

  finish()
  await flush()
  assert.equal(replay.nodes.length, 0)
  assert.equal(replay.render().isListening, false)
})

test('late port and track events cannot affect replacement capture and Stop cancels a queued restart', async t => {
  const replay = fixture(t)
  const state = replay.render('virtual')
  await flush()
  const { port, options } = replay.nodes[0]
  assert.deepEqual(options, {
    channelCount: 2, channelCountMode: 'clamped-max', channelInterpretation: 'discrete', outputChannelCount: [1],
  })
  const late = port.onmessage!
  state.stopListening()
  assert.equal(port.onmessage, null)
  assert.equal(port.close.mock.callCount(), 1)
  assert.equal(await state.startListening(), true)

  const left = new Float32Array(4096).fill(0.25)
  const right = new Float32Array(4096).fill(-0.5)
  const block = new MessageEvent('message', { data: { channels: [left, right], startFrame: 0 } })
  late(block)
  assert.equal(await state.clipBuffer(), null)
  replay.nodes[1].port.onmessage!(block)
  assert.equal((await state.clipBuffer())?.durationMs, 85)
  replay.tracks[0].dispatchEvent(new Event('ended'))
  assert.equal(replay.timers.size, 0)
  replay.tracks[1].dispatchEvent(new Event('ended'))
  assert.equal(replay.timers.size, 1)
  state.stopListening()
  assert.equal(replay.timers.size, 0)
})
