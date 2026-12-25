import assert from 'node:assert/strict'
import { mock, test, type TestContext } from 'node:test'
import { encodePcmWav, SILENT_MIC_TEST_MESSAGE } from '../../shared/replayCapture'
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
      return [entry.value, (value: unknown) => {
        entry.value = typeof value === 'function' ? value(entry.value) : value
      }]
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
  const timers = new Map<() => void, number>()
  const intervals = new Map<() => void, number>()
  const tracks: ReturnType<typeof openTrack>[] = []
  const nodes: ReplayNode[] = []
  const addModule = t.mock.fn(async (_url: string) => load())
  const closeContext = t.mock.fn(async () => {})
  const resumeContext = t.mock.fn(async () => {})
  const playback = t.mock.fn()
  const graphNode = { connect() {}, disconnect() {} }
  let deviceId = 'test-input'
  let outputGroupId = 'headphones'

  function openTrack(selectedDevice: string) {
    return Object.assign(new EventTarget(), {
      label: 'Test input', readyState: 'live', enabled: true,
      getSettings: () => ({ deviceId: selectedDevice }), stop: t.mock.fn(),
    })
  }

  class ReplayNode {
    onprocessorerror: ((event: Event) => void) | null = null
    port = {
      onmessage: null as ((event: MessageEvent<Block>) => void) | null,
      postMessage: t.mock.fn((_message: string) => {}),
      close: t.mock.fn(),
    }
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

  const getUserMedia = t.mock.fn(async () => {
    const track = openTrack(deviceId)
    tracks.push(track)
    return { getAudioTracks: () => [track], getTracks: () => [track] }
  })
  const finishDisplayOpen = t.mock.fn(async () => {})
  const getDisplayMedia = t.mock.fn(async () => {
    const track = openTrack(outputGroupId)
    tracks.push(track)
    await finishDisplayOpen()
    return { getAudioTracks: () => [track], getTracks: () => [track], getVideoTracks: () => [] }
  })
  const enumerateDevices = t.mock.fn(async () => [
    { kind: 'audioinput', deviceId: 'default', groupId: deviceId, label: 'Default input' },
    { kind: 'audiooutput', deviceId: 'default', groupId: outputGroupId, label: 'Default' },
  ])
  const getCapabilities = t.mock.fn(async () => ({ loopbackSupported: true, platform: 'win32' }))
  let loopbackEnabled = false
  const mediaDevices = Object.assign(new EventTarget(), { getUserMedia, getDisplayMedia, enumerateDevices })
  const globals = {
    navigator: { mediaDevices },
    window: {
      location: { href: 'file:///C:/SlipUpClipz/resources/app.asar/dist/index.html' },
      electronAPI: { isElectron: true, systemAudio: {
        getCapabilities,
        enableLoopback: async () => { loopbackEnabled = true },
        disableLoopback: async () => { loopbackEnabled = false },
      } },
      setTimeout(action: () => void, delay: number) { timers.set(action, delay); return action },
      clearTimeout(action: () => void) { timers.delete(action) },
      setInterval(action: () => void, delay: number) { intervals.set(action, delay); return action },
      clearInterval(action: () => void) { intervals.delete(action) },
    },
    AudioContext: class {
      sampleRate = 48_000
      audioWorklet = { addModule }
      createMediaStreamSource() { return graphNode }
      createGain() { return { ...graphNode, gain: { value: 1 } } }
      resume = resumeContext
      close = closeContext
    },
    AudioWorkletNode: ReplayNode,
    Audio: class {
      onended: (() => void) | null = null
      async play() { playback(); queueMicrotask(() => this.onended?.()) }
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }

  const render = (source: ReplayCaptureConfig['source'] = 'microphone', audioInputDeviceId: string | null = 'test-input') => hooks.render(() => useReplayBuffer({
    source, audioInputDeviceId, virtualAudioInputDeviceId: 'test-input',
  }))
  return {
    render, unmount: hooks.unmount, timers, tracks, nodes, addModule, closeContext, resumeContext, getUserMedia, playback,
    getDisplayMedia, enumerateDevices, finishDisplayOpen, getCapabilities,
    isLoopbackEnabled: () => loopbackEnabled,
    deviceChange: () => mediaDevices.dispatchEvent(new Event('devicechange')),
    setOutput: (groupId: string) => { outputGroupId = groupId },
    async runRestart() {
      const [[restart, delay]] = timers
      assert.equal(delay, 1500)
      timers.delete(restart)
      restart()
      await flush()
    },
    tickWatchdog() {
      const watchdog = [...intervals].find(([, delay]) => delay === 3000)
      assert(watchdog)
      watchdog[0]()
    },
    setDevice: (id: string) => { deviceId = id },
  }
}

test('Stop closes a pending worklet and only the newer Start can listen', async t => {
  const pending: (() => void)[] = []
  const replay = fixture(t, () => new Promise<void>(resolve => pending.push(resolve)))
  const initial = replay.render()
  await flush()
  assert.equal(replay.render().isRequestingMic, true)
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
  assert.deepEqual(replay.addModule.mock.calls[0].arguments, [
    'file:///C:/SlipUpClipz/resources/app.asar/dist/worklets/replay-capture-processor.js',
  ])

  initial.stopListening()
  assert.equal(replay.render().isRequestingMic, false)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  const newer = initial.startListening()
  await flush()
  pending[0]()
  await flush()
  assert.equal(replay.nodes.length, 0)
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
  assert.equal(replay.render().isListening, false)
  assert.equal(replay.render().isRequestingMic, true)

  pending[1]()
  assert.equal(await newer, true)
  assert.equal(replay.getUserMedia.mock.callCount(), 1)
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
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
})

test('a rejected worklet load reports a recorder error without opening a device', async t => {
  const replay = fixture(t, async () => { throw new Error('Module request failed') })
  replay.render()
  await flush()
  const state = replay.render()
  assert.equal(state.error, 'Could not load the replay audio recorder. Restart the app and try again.')
  assert.equal(state.isRequestingMic, false)
  assert.equal(state.isListening, false)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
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
  assert.equal(replay.getUserMedia.mock.callCount(), 0)

  finish()
  await flush()
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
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
  assert.equal(port.postMessage.mock.callCount(), 0)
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

test('the first device request sees a default change during module load', async t => {
  let finish!: () => void
  const replay = fixture(t, () => new Promise<void>(resolve => { finish = resolve }))
  replay.render('microphone', null)
  await flush()
  replay.setDevice('new-default')
  assert.equal(replay.getUserMedia.mock.callCount(), 0)
  finish()
  await flush()
  assert.equal(replay.render('microphone', null).isListening, true)
  assert.equal(replay.tracks[0].getSettings().deviceId, 'new-default')
})

test('a failed device request closes the context created for its worklet', async t => {
  const replay = fixture(t)
  replay.getUserMedia.mock.mockImplementation(async () => { throw new Error('Device unavailable') })
  replay.render('virtual')
  await flush()
  const state = replay.render('virtual')
  assert.equal(state.error, 'Device unavailable')
  assert.equal(state.isListening, false)
  assert.equal(replay.addModule.mock.callCount(), 1)
  assert.equal(replay.closeContext.mock.callCount(), 1)
})

test('a track ending in the first microtask after attachment queues a restart', async t => {
  const replay = fixture(t)
  replay.resumeContext.mock.mockImplementationOnce(async () => {
    queueMicrotask(() => replay.tracks[0].dispatchEvent(new Event('ended')))
  })
  replay.render()
  await flush()
  assert.equal(replay.timers.size, 1)
  assert.equal(replay.render().isListening, false)
})

test('replay acknowledges early blocks and preserves a 48,000-frame gap in the WAV', async t => {
  const replay = fixture(t)
  const state = replay.render('virtual')
  await flush()
  const { port } = replay.nodes[0]
  const first = new Float32Array(128).fill(0.25)
  const last = new Float32Array(128).fill(-0.25)
  for (const [startFrame, samples] of [[1_000, first], [1_127, last], [49_128, last]] as const) {
    port.onmessage!(new MessageEvent('message', { data: { channels: [samples], startFrame } }))
  }
  assert.deepEqual(port.postMessage.mock.calls.map(call => call.arguments), [['ack'], ['ack'], ['ack']])
  const clip = await state.clipBuffer()
  assert(clip)
  const expected = new Float32Array(first.length + 48_000 + last.length)
  expected.set(first)
  expected.set(last, first.length + 48_000)
  assert.equal(clip.durationMs, 1_005)
  assert.deepEqual(new Uint8Array(await clip.blob.arrayBuffer()), encodePcmWav([expected], 48_000))
})

test('only successful microphone tests below 0.02 show the quiet warning', async t => {
  const replay = fixture(t)
  const state = replay.render()
  await flush()
  const normal = 'Microphone test passed. You should have heard your recording.'
  for (const [index, [peak, message]] of ([
    [0.01, 'Microphone test passed, but your microphone is very quiet. Raise its input level in Windows Sound settings.'],
    [0.02, normal],
    [0.1, normal],
    [0, SILENT_MIC_TEST_MESSAGE],
  ] as const).entries()) {
    const result = state.testMicrophone()
    const channels = [new Float32Array(4096).fill(peak)]
    replay.nodes[0].port.onmessage!(new MessageEvent('message', { data: { channels, startFrame: index * 4096 } }))
    const [finish] = replay.timers.keys()
    assert(replay.timers.delete(finish))
    finish()
    assert.equal(await result, peak > 0)
    assert.equal(replay.render().micTestMessage, message)
  }
  assert.equal(replay.playback.mock.callCount(), 3)
})

test('the watchdog distinguishes silent blocks from a stall and clears stale audio before retrying', async t => {
  const replay = fixture(t)
  replay.render('virtual')
  await flush()
  const state = replay.render('virtual')
  const { port } = replay.nodes[0]
  for (const startFrame of [0, 4096]) {
    port.onmessage!(new MessageEvent('message', { data: { channels: [new Float32Array(4096)], startFrame } }))
    replay.tickWatchdog()
    replay.tickWatchdog()
    assert.equal(replay.timers.size, 0)
  }
  assert(await state.clipBuffer())
  replay.tickWatchdog()
  assert.equal(replay.render('virtual').isListening, false)
  assert.equal(await state.clipBuffer(), null)
  assert.equal(replay.getUserMedia.mock.callCount(), 1)

  replay.getUserMedia.mock.mockImplementation(async () => { throw new Error('Device unavailable') })
  const [[restart, delay]] = replay.timers
  assert.equal(delay, 1500)
  replay.timers.delete(restart)
  restart()
  await flush()
  assert.equal(replay.getUserMedia.mock.callCount(), 2)
  assert.equal(replay.render('virtual').error, 'Device unavailable')
  assert.equal(replay.timers.size, 0)
})

test('a current processor error tears down capture and queues one restart that Stop cancels', async t => {
  const replay = fixture(t)
  const state = replay.render()
  await flush()
  const node = replay.nodes[0]
  assert(node.onprocessorerror)
  const fail = node.onprocessorerror
  fail(new Event('processorerror'))
  fail(new Event('processorerror'))
  assert.equal(node.onprocessorerror, null)
  assert.equal(replay.render().isListening, false)
  assert.equal(replay.closeContext.mock.callCount(), 1)
  assert.deepEqual([...replay.timers.values()], [1500])

  state.stopListening()
  fail(new Event('processorerror'))
  assert.equal(replay.timers.size, 0)
  assert.equal(replay.getUserMedia.mock.callCount(), 1)
})

test('a late processor error cannot restart a replacement graph', async t => {
  const replay = fixture(t)
  const state = replay.render()
  await flush()
  const fail = replay.nodes[0].onprocessorerror
  assert(fail)
  assert.equal(await state.startListening(), true)
  fail(new Event('processorerror'))
  assert.equal(replay.render().isListening, true)
  assert.equal(replay.tracks[1].stop.mock.callCount(), 0)
  assert.equal(replay.timers.size, 0)
})

test('stalled frames and processor errors do not interrupt a microphone test', async t => {
  const replay = fixture(t)
  replay.render()
  await flush()
  const state = replay.render()
  const testing = state.testMicrophone()
  const [finish] = replay.timers.keys()
  for (let tick = 0; tick < 3; tick += 1) replay.tickWatchdog()
  replay.nodes[0].onprocessorerror!(new Event('processorerror'))
  assert.equal(replay.render().isListening, true)
  assert.deepEqual([...replay.timers.values()], [5000])

  replay.timers.delete(finish)
  finish()
  await testing
  replay.tickWatchdog()
  assert.deepEqual([...replay.timers.values()], [1500])
})

test('only the devicechange reporting a new default output restarts system capture', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()

  replay.deviceChange()
  await flush()
  assert.equal(replay.timers.size, 0)
  assert.equal(replay.render('system').isListening, true)

  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  assert.deepEqual([...replay.timers.values()], [1500])
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)

  await replay.runRestart()
  replay.deviceChange()
  await flush()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('unrelated device changes leave system capture running', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setDevice('other-input')
  replay.deviceChange()
  await flush()
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.timers.size, 0)
})

test('an empty or missing default output group leaves system capture running', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('')
  replay.deviceChange()
  replay.enumerateDevices.mock.mockImplementationOnce(async () => [])
  replay.deviceChange()
  await flush()
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.timers.size, 0)
})

test('a default output change while opening loopback is caught without a later event', async t => {
  const replay = fixture(t)
  let finish!: () => void
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  replay.render('system')
  await flush()
  assert.equal(replay.tracks[0].getSettings().deviceId, 'headphones')
  replay.setOutput('speakers')
  replay.deviceChange()
  finish()
  await flush()
  assert.deepEqual([...replay.timers.values()], [1500])
})

test('unplugging before loopback binds and replugging before it opens restarts on the restored default', async t => {
  const replay = fixture(t)
  let bind!: () => void
  let finish!: () => void
  replay.getCapabilities.mock.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { bind = resolve })
    return { loopbackSupported: true, platform: 'win32' }
  })
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  bind()
  await flush()
  assert.equal(replay.tracks[0].getSettings().deviceId, 'speakers')
  replay.setOutput('headphones')
  replay.deviceChange()
  finish()
  await flush()

  assert.deepEqual([...replay.timers.values()], [1500])
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)
  await replay.runRestart()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.nodes.length, 1)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'headphones')
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('when the baseline is missing, two different valid opening readings trigger one replacement', async t => {
  const replay = fixture(t)
  let finish!: () => void
  replay.enumerateDevices.mock.mockImplementationOnce(async () => [])
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  replay.render('system')
  await flush()
  replay.deviceChange()
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  finish()
  await flush()

  assert.deepEqual([...replay.timers.values()], [1500])
  await replay.runRestart()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('unrelated device events during opening leave the capture running', async t => {
  const replay = fixture(t)
  let finish!: () => void
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  replay.render('system')
  await flush()
  replay.setDevice('other-input')
  replay.deviceChange()
  replay.deviceChange()
  finish()
  await flush()

  assert.equal(replay.enumerateDevices.mock.callCount(), 4)
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.timers.size, 0)
})

test('a default change caused by opening loopback retries on the new default', async t => {
  const replay = fixture(t)
  replay.getCapabilities.mock.mockImplementationOnce(async () => {
    replay.setOutput('speakers')
    replay.deviceChange()
    return { loopbackSupported: true, platform: 'win32' }
  })
  replay.render('system')
  await flush()
  assert.deepEqual([...replay.timers.values()], [1500])

  await replay.runRestart()
  replay.deviceChange()
  await flush()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('unplugging again during the opening retry ends live on the latest default', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()

  for (const [boundOutput, newOutput] of [['speakers', 'headphones'], ['headphones', 'speakers']]) {
    let finish!: () => void
    replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await replay.runRestart()
    assert.equal(replay.tracks.at(-1)?.getSettings().deviceId, boundOutput)
    replay.setOutput(newOutput)
    replay.deviceChange()
    finish()
    await flush()
    assert.deepEqual([...replay.timers.values()], [1500])
  }

  await replay.runRestart()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 4)
  assert.equal(replay.tracks[3].getSettings().deviceId, 'speakers')
  assert.equal(replay.tracks[3].stop.mock.callCount(), 0)
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('constant flapping during opening stops after four retries and later device changes still restart', async t => {
  const replay = fixture(t)
  replay.finishDisplayOpen.mock.mockImplementation(async () => {
    const boundOutput = replay.tracks.at(-1)?.getSettings().deviceId
    replay.setOutput(boundOutput === 'headphones' ? 'speakers' : 'headphones')
    replay.deviceChange()
  })
  replay.render('system')
  await flush()

  for (let retry = 0; retry < 4; retry += 1) {
    assert.deepEqual([...replay.timers.values()], [1500])
    await replay.runRestart()
  }
  assert.equal(replay.getDisplayMedia.mock.callCount(), 5)
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
  const [clearMessage] = replay.timers.keys()
  replay.timers.delete(clearMessage)
  clearMessage()

  replay.deviceChange()
  await flush()
  assert.equal(replay.timers.size, 0)
  replay.finishDisplayOpen.mock.mockImplementation(async () => {})
  replay.setOutput('other-speakers')
  replay.deviceChange()
  await flush()
  await replay.runRestart()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 6)
  assert.equal(replay.tracks[5].getSettings().deviceId, 'other-speakers')
  assert.equal(replay.render('system').isListening, true)
})

test('manual Start cancels a queued automatic restart and keeps the new default live', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  assert.deepEqual([...replay.timers.values()], [1500])

  assert.equal(await state.startListening(), true)
  await flush()
  assert.equal(replay.timers.size, 0)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.tracks[1].stop.mock.callCount(), 0)
  assert.equal(replay.render('system').isListening, true)
})

test('the restarted message timeout leaves a newer failure visible', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  await replay.runRestart()
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.render('system').error, 'Audio capture restarted.')
  const [[clearMessage, delay]] = replay.timers
  assert.equal(delay, 4000)

  assert.equal(await state.clipBuffer(), null)
  const failure = 'Nothing in the replay buffer yet. Keep the audio playing for a moment.'
  assert.equal(replay.render('system').error, failure)
  replay.timers.delete(clearMessage)
  clearMessage()
  assert.equal(replay.render('system').error, failure)
})

test('Stop switches off loopback when an opening capture returns late', async t => {
  const replay = fixture(t)
  let bind!: () => void
  replay.getCapabilities.mock.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { bind = resolve })
    return { loopbackSupported: true, platform: 'win32' }
  })
  const state = replay.render('system')
  await flush()
  state.stopListening()
  assert.equal(replay.isLoopbackEnabled(), false)
  bind()
  await flush()
  assert.equal(replay.tracks[0].stop.mock.callCount(), 1)
  assert.equal(replay.isLoopbackEnabled(), false)
  assert.equal(replay.render('system').isListening, false)

  replay.setOutput('speakers')
  assert.equal(await state.startListening(), true)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'speakers')
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.isLoopbackEnabled(), true)
})

test('unplug and replug during the restart delay opens one capture on the current default', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  assert.deepEqual([...replay.timers.values()], [1500])

  const checks = replay.enumerateDevices.mock.callCount()
  replay.setOutput('headphones')
  replay.deviceChange()
  await flush()
  assert.equal(replay.enumerateDevices.mock.callCount(), checks)
  await replay.runRestart()
  replay.deviceChange()
  await flush()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].getSettings().deviceId, 'headphones')
  assert.equal(replay.tracks[1].stop.mock.callCount(), 0)
  assert.equal(replay.render('system').isListening, true)
  assert.deepEqual([...replay.timers.values()], [4000])
})

test('Stop during a default output check removes the listener and discards the answer', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.setOutput('speakers')
  const devices = await replay.enumerateDevices()
  let finish!: (value: typeof devices) => void
  replay.enumerateDevices.mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  replay.deviceChange()
  state.stopListening()
  finish(devices)
  await flush()

  const checks = replay.enumerateDevices.mock.callCount()
  replay.deviceChange()
  assert.equal(replay.enumerateDevices.mock.callCount(), checks)
  assert.equal(replay.render('system').isListening, false)
  assert.equal(replay.timers.size, 0)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
})

test('a late default output answer cannot restart a replacement system stream', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  const devices = await replay.enumerateDevices()
  let finish!: (value: typeof devices) => void
  replay.enumerateDevices.mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  replay.deviceChange()

  replay.setOutput('speakers')
  assert.equal(await state.startListening(), true)
  finish(devices)
  await flush()
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.tracks[1].stop.mock.callCount(), 0)
  assert.equal(replay.timers.size, 0)
})

test('an unanswered default output check times out without restarting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  const devices = await replay.enumerateDevices()
  let finish!: (value: typeof devices) => void
  replay.enumerateDevices.mock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  replay.deviceChange()

  t.mock.timers.tick(10_000)
  await flush()
  finish(devices)
  await flush()
  assert.equal(replay.render('system').isListening, true)
  assert.equal(replay.timers.size, 0)
})

test('microphone capture ignores default output changes', async t => {
  const replay = fixture(t)
  replay.render()
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  assert.equal(replay.render().isListening, true)
  assert.equal(replay.enumerateDevices.mock.callCount(), 0)
  assert.equal(replay.timers.size, 0)
})

test('a default output change does not interrupt a microphone test', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  const testing = state.testMicrophone()
  replay.setOutput('speakers')
  replay.deviceChange()
  await flush()
  assert.equal(replay.render('system').isListening, true)
  const [[finish, delay]] = replay.timers
  assert.equal(delay, 5000)
  replay.timers.delete(finish)
  finish()
  await testing
  assert.equal(replay.timers.size, 0)
})
