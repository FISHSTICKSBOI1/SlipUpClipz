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
  const liveKeepAwake = new Set<KeepAwakeNode>()
  const startKeepAwake = t.mock.fn(() => {})
  let deviceId = 'test-input'
  let defaultOutput = 'headphones'
  let now = 0

  function openTrack(selectedDevice: string, boundOutput?: string) {
    const track = Object.assign(new EventTarget(), {
      label: 'Test input', readyState: 'live', enabled: true, boundOutput,
      getSettings: () => ({ deviceId: selectedDevice }),
      stop: t.mock.fn(() => { track.readyState = 'ended' }),
    })
    return track
  }

  class GraphNode {
    destinations: object[] = []
    connect(destination: object) { this.destinations.push(destination) }
    disconnect = t.mock.fn(() => { this.destinations.length = 0 })
  }

  class KeepAwakeNode extends GraphNode {
    offset = { value: 1 }
    start = t.mock.fn(() => {
      startKeepAwake()
      liveKeepAwake.add(this)
    })
    stop = t.mock.fn(() => {
      if (!liveKeepAwake.delete(this)) throw new Error('Constant source is not running')
    })
  }

  const createConstantSource = t.mock.fn(() => new KeepAwakeNode())
  class TestAudioContext {
    sampleRate = 48_000
    audioWorklet = { addModule }
    destination = new GraphNode()
    source = new GraphNode()
    mute = Object.assign(new GraphNode(), { gain: { value: 1 } })
    createMediaStreamSource() { return this.source }
    createGain() { return this.mute }
    createConstantSource = createConstantSource
    resume = resumeContext
    close = closeContext
  }

  class ReplayNode extends GraphNode {
    onprocessorerror: ((event: Event) => void) | null = null
    port = {
      onmessage: null as ((event: MessageEvent<Block>) => void) | null,
      postMessage: t.mock.fn((_message: string) => {}),
      close: t.mock.fn(),
    }
    context: TestAudioContext
    name: string
    options: AudioWorkletNodeOptions
    constructor(context: TestAudioContext, name: string, options: AudioWorkletNodeOptions) {
      super()
      this.context = context
      this.name = name
      this.options = options
      nodes.push(this)
    }
  }

  const getUserMedia = t.mock.fn(async () => {
    const track = openTrack(deviceId)
    tracks.push(track)
    return { getAudioTracks: () => [track], getTracks: () => [track] }
  })
  const finishDisplayOpen = t.mock.fn(async () => {})
  const getDisplayMedia = t.mock.fn(async () => {
    const track = openTrack('loopback', defaultOutput)
    tracks.push(track)
    await finishDisplayOpen()
    return { getAudioTracks: () => [track], getTracks: () => [track], getVideoTracks: () => [] }
  })
  const enumerateDevices = t.mock.fn(async () => [] as MediaDeviceInfo[])
  const getCapabilities = t.mock.fn(async () => ({ loopbackSupported: true, platform: 'win32' }))
  const deviceEvents = new EventTarget()
  const subscribe = t.mock.fn(deviceEvents.addEventListener.bind(deviceEvents))
  const unsubscribe = t.mock.fn(deviceEvents.removeEventListener.bind(deviceEvents))
  const mediaDevices = {
    getUserMedia, getDisplayMedia, enumerateDevices, addEventListener: subscribe, removeEventListener: unsubscribe,
  }
  const globals = {
    navigator: { mediaDevices },
    performance: { now: () => now },
    window: {
      location: { href: 'file:///C:/SlipUpClipz/resources/app.asar/dist/index.html' },
      electronAPI: { isElectron: true, systemAudio: {
        getCapabilities,
        enableLoopback: async () => {},
        disableLoopback: async () => {},
      } },
      setTimeout(action: () => void, delay: number) { timers.set(action, delay); return action },
      clearTimeout(action: () => void) { timers.delete(action) },
      setInterval(action: () => void, delay: number) { intervals.set(action, delay); return action },
      clearInterval(action: () => void) { intervals.delete(action) },
    },
    AudioContext: TestAudioContext,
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
    getDisplayMedia, enumerateDevices, finishDisplayOpen, subscribe, unsubscribe,
    createConstantSource, startKeepAwake, liveKeepAwake,
    deviceChange: () => deviceEvents.dispatchEvent(new Event('devicechange')),
    setOutput: (output: string) => { defaultOutput = output },
    assertCurrentOutput() {
      assert.equal(render('system').isListening, true)
      assert.deepEqual(tracks.filter(track => track.readyState === 'live').map(track => track.boundOutput), [defaultOutput])
    },
    async advance(ms: number) {
      const elapse = (delta: number) => {
        now += delta
        ms -= delta
        for (const [action, delay] of timers) timers.set(action, delay - delta)
      }
      while (timers.size > 0) {
        const next = Math.min(...timers.values())
        if (next > ms) break
        elapse(next)
        const [action] = [...timers].find(([, delay]) => delay === 0)!
        timers.delete(action)
        action()
        await flush()
      }
      elapse(ms)
    },
    tickWatchdog() {
      const watchdog = [...intervals].find(([, delay]) => delay === 3000)
      assert(watchdog)
      watchdog[0]()
    },
    setDevice: (id: string) => { deviceId = id },
  }
}

for (const source of ['microphone', 'system'] as const) {
  test(`${source} capture keeps its context awake until restart or stop`, async t => {
    const replay = fixture(t)
    const state = replay.render(source)
    await flush()

    for (let index = 0; index < 4; index++) {
      assert.equal(replay.render(source).isListening, true)
      assert.equal(replay.createConstantSource.mock.callCount(), index + 1)
      const keepAwake = replay.createConstantSource.mock.calls[index].result
      assert(keepAwake)
      const processor = replay.nodes[index]
      const { destination, source: input, mute } = processor.context
      assert.equal(keepAwake.offset.value, 1e-6)
      assert.equal(keepAwake.destinations.length, 1)
      assert.equal(keepAwake.destinations[0], destination)
      assert.equal(keepAwake.start.mock.callCount(), 1)
      assert.deepEqual([...replay.liveKeepAwake], [keepAwake])
      assert.deepEqual(input.destinations, [processor])
      assert.deepEqual(processor.destinations, [mute])
      assert.deepEqual(mute.destinations, [destination])
      assert.equal(mute.gain.value, 0)

      if (index < 3) {
        replay.tracks[index].dispatchEvent(new Event('ended'))
      } else {
        state.stopListening()
        state.stopListening()
      }
      assert.equal(replay.liveKeepAwake.size, 0)
      assert.equal(keepAwake.stop.mock.callCount(), 1)
      assert.equal(keepAwake.disconnect.mock.callCount(), 1)
      assert.deepEqual(keepAwake.destinations, [])
      if (index < 3) await replay.advance(1500)
    }
    assert.equal(replay.render(source).isListening, false)
  })
}

for (const failure of ['create', 'start'] as const) {
  test(`capture records PCM when the keep-awake source fails to ${failure}`, async t => {
    const replay = fixture(t)
    const operation = failure === 'create' ? replay.createConstantSource : replay.startKeepAwake
    operation.mock.mockImplementationOnce(() => { throw new Error('Keep-awake unavailable') })
    const state = replay.render()
    await flush()

    assert.equal(operation.mock.callCount(), 1)
    assert.equal(replay.render().isListening, true)
    assert.equal(replay.liveKeepAwake.size, 0)
    const samples = new Float32Array(4096).fill(0.25)
    replay.nodes[0].port.onmessage!(new MessageEvent('message', { data: { channels: [samples], startFrame: 0 } }))
    const clip = await state.clipBuffer()
    assert(clip)
    assert.deepEqual(new Uint8Array(await clip.blob.arrayBuffer()), encodePcmWav([samples], 48_000))

    if (failure === 'start') {
      const keepAwake = replay.createConstantSource.mock.calls[0].result
      assert(keepAwake)
      assert.equal(keepAwake.stop.mock.callCount(), 1)
      assert.equal(keepAwake.disconnect.mock.callCount(), 1)
      assert.deepEqual(keepAwake.destinations, [])
    }
    state.stopListening()
  })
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
  assert.equal(replay.createConstantSource.mock.callCount(), 0)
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

for (const [action, initial, current] of [
  ['unplug', 'headphones', 'speakers'],
  ['replug', 'speakers', 'headphones'],
  ['unrelated device change', 'speakers', 'speakers'],
]) {
  test(`system capture reconnects once after a plain ${action}`, async t => {
    const replay = fixture(t)
    replay.setOutput(initial)
    replay.render('system')
    await flush()
    replay.assertCurrentOutput()

    replay.setOutput(current)
    replay.deviceChange()
    await replay.advance(1499)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
    assert.equal(replay.tracks[0].readyState, 'live')
    await replay.advance(1)
    replay.assertCurrentOutput()
    assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
    assert.equal(replay.timers.size, 0)
    assert.equal(replay.subscribe.mock.callCount(), 1)
    assert.equal(replay.unsubscribe.mock.callCount(), 0)
  })
}

for (const enumeration of ['misleading', 'missing']) {
  test(`A-B-A during opening binds to A with ${enumeration} enumeration`, async t => {
    const replay = fixture(t)
    if (enumeration === 'misleading') {
      replay.enumerateDevices.mock.mockImplementation(async () => [{
        kind: 'audiooutput', deviceId: 'default', groupId: 'speakers', label: 'Speakers', toJSON() {},
      }])
    }
    let startBinding!: () => void
    let completeOpening!: () => void
    replay.addModule.mock.mockImplementationOnce(() => new Promise<void>(resolve => { startBinding = resolve }))
    replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { completeOpening = resolve }))
    replay.render('system')
    replay.setOutput('speakers')
    replay.deviceChange()
    startBinding()
    await flush()
    assert.equal(replay.tracks[0].boundOutput, 'speakers')

    replay.setOutput('headphones')
    replay.deviceChange()
    await replay.advance(1500)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
    assert.deepEqual([...replay.timers.values()], [1500])
    completeOpening()
    await flush()
    assert.equal(replay.render('system').isListening, true)
    await replay.advance(1500)
    replay.assertCurrentOutput()
    assert.equal(replay.enumerateDevices.mock.callCount(), 0)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  })
}

test('events just after opening wait for quiet and back off from a device-triggered start', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await replay.advance(1500)
  replay.assertCurrentOutput()

  await replay.advance(1)
  replay.setOutput('dock')
  replay.deviceChange()
  await replay.advance(1)
  replay.setOutput('headphones')
  replay.deviceChange()
  await replay.advance(2999)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  await replay.advance(1)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)

  await replay.advance(10_000)
  replay.setOutput('speakers')
  replay.deviceChange()
  await replay.advance(1500)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 4)
})

test('a burst after a device reconnect doubles the delay only once', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  await replay.advance(1500)
  replay.assertCurrentOutput()

  for (const output of ['dock', 'speakers', 'headphones']) {
    await replay.advance(500)
    replay.setOutput(output)
    replay.deviceChange()
    assert.deepEqual([...replay.timers.values()], [3000])
  }
  await replay.advance(2999)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  await replay.advance(1)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
})

test('six changes in a row keep one timer and reconnect after the last change', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  for (let index = 1; index <= 6; index += 1) {
    replay.setOutput(`output-${index}`)
    replay.deviceChange()
    assert.deepEqual([...replay.timers.values()], [1500])
    await replay.advance(1000)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
  }
  await replay.advance(499)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
  await replay.advance(1)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
})

test('a driver that fires on every open makes 14 starts in five minutes', async t => {
  const replay = fixture(t)
  replay.finishDisplayOpen.mock.mockImplementation(async () => { replay.deviceChange() })
  replay.render('system')
  await flush()
  for (const delay of [1500, 3000, 6000, 12_000, 24_000, 30_000]) {
    assert.deepEqual([...replay.timers.values()], [delay])
    await replay.advance(delay)
  }
  await replay.advance(300_000 - 76_500)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 14)
  assert.deepEqual([...replay.timers.values()], [16_500])
  replay.assertCurrentOutput()
})

test('changing the saved microphone keeps the quiet reconnect on the current output', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.deviceChange()
  await replay.advance(500)
  replay.render('system', 'new-input')
  await flush()
  await replay.advance(500)
  replay.setOutput('speakers')
  await replay.advance(34_000)
  assert.equal(replay.render('system', 'new-input').isListening, true)
  assert.deepEqual(replay.tracks.filter(track => track.readyState === 'live').map(track => track.boundOutput), ['speakers'])
})

test('a transient device reconnect failure retries once on the current output', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.getDisplayMedia.mock.mockImplementationOnce(async () => { throw new Error('Device unavailable') })
  replay.deviceChange()
  await replay.advance(1500)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.render('system').isListening, false)

  replay.setOutput('speakers')
  await replay.advance(2999)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  await replay.advance(1)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
  assert.equal(replay.timers.size, 0)
})

for (const stillOpening of [false, true]) {
  const startState = stillOpening ? 'still opening' : 'already listening'
  test(`a stale device reconnect retry preserves a manual Start that is ${startState} when the retry is due`, async t => {
    const replay = fixture(t)
    const state = replay.render('system')
    await flush()
    replay.getDisplayMedia.mock.mockImplementationOnce(async () => { throw new Error('Device unavailable') })
    replay.setOutput('speakers')
    replay.deviceChange()
    await replay.advance(1500)
    assert.equal(replay.render('system').isListening, false)
    assert.deepEqual([...replay.timers.values()], [3000])

    await replay.advance(1000)
    let finishOpen!: () => void
    if (stillOpening) {
      replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finishOpen = resolve }))
    }
    const starting = state.startListening()
    if (stillOpening) {
      await flush()
      await replay.advance(2000)
      assert.equal(replay.render('system').isRequestingMic, true)
      finishOpen()
    }
    assert.equal(await starting, true)
    replay.assertCurrentOutput()
    const manualTrack = replay.tracks[1]
    const samples = new Float32Array(81_920).fill(0.25)
    replay.nodes[1].port.onmessage!(new MessageEvent('message', { data: { channels: [samples], startFrame: 0 } }))

    await replay.advance(stillOpening ? 3000 : 2000)
    assert.equal(manualTrack.readyState, 'live')
    assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
    assert.equal(replay.timers.size, 0)
    const clip = await state.clipBuffer()
    assert(clip)
    assert.deepEqual(new Uint8Array(await clip.blob.arrayBuffer()), encodePcmWav([samples], 48_000))
  })
}

test('a permanent device reconnect failure makes exactly two attempts per device change', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.getDisplayMedia.mock.mockImplementation(async () => { throw new Error('Device unavailable') })

  for (const attempts of [3, 5]) {
    replay.deviceChange()
    await replay.advance(60_000)
    assert.equal(replay.getDisplayMedia.mock.callCount(), attempts)
    assert.equal(replay.render('system').isListening, false)
    assert.match(replay.render('system').error ?? '', /System audio loopback is unavailable/)
    assert.equal(replay.timers.size, 0)
  }
})

test('Stop cancels the retry after a failed device reconnect', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.getDisplayMedia.mock.mockImplementationOnce(async () => { throw new Error('Device unavailable') })
  replay.deviceChange()
  await replay.advance(1500)
  assert.deepEqual([...replay.timers.values()], [3000])

  state.stopListening()
  assert.equal(replay.timers.size, 0)
  await replay.advance(30_000)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.render('system').isListening, false)
})

test('a failed system start stays wanted and recovers on replug', async t => {
  const replay = fixture(t)
  replay.getDisplayMedia.mock.mockImplementationOnce(async () => { throw new Error('Device unavailable') })
  replay.render('system')
  await flush()
  assert.equal(replay.render('system').isListening, false)
  assert(replay.render('system').error)
  assert.equal(replay.subscribe.mock.callCount(), 1)

  replay.setOutput('speakers')
  replay.deviceChange()
  await replay.advance(1500)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.subscribe.mock.callCount(), 1)
})

test('Stop cancels the wait and ignores events until recording is wanted again', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  state.stopListening()
  replay.deviceChange()
  assert.equal(replay.timers.size, 0)
  await replay.advance(30_000)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
  assert.equal(replay.render('system').isListening, false)
  assert.equal(replay.unsubscribe.mock.callCount(), 0)

  assert.equal(await state.startListening(), true)
  replay.setOutput('headphones')
  replay.deviceChange()
  await replay.advance(1500)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
})

for (const exit of ['unmount', 'source change']) {
  test(`${exit} removes the listener and cancels a pending reconnect`, async t => {
    const replay = fixture(t)
    replay.render('system')
    await flush()
    replay.setOutput('speakers')
    replay.deviceChange()
    if (exit === 'unmount') replay.unmount()
    else replay.render('virtual')
    replay.deviceChange()
    assert.equal(replay.unsubscribe.mock.callCount(), 1)
    assert.equal(replay.timers.size, 0)
    await replay.advance(30_000)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
    assert.equal(replay.tracks[0].readyState, 'ended')
  })
}

test('a microphone test delays system recovery until it finishes', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.setOutput('speakers')
  replay.deviceChange()
  const testing = state.testMicrophone()
  await replay.advance(5000)
  await testing
  assert.equal(replay.getDisplayMedia.mock.callCount(), 1)
  assert.deepEqual([...replay.timers.values()], [1000])
  await replay.advance(1000)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
})

test('a clip being saved during reconnect keeps its original PCM snapshot', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  const samples = new Float32Array(4096).fill(0.25)
  replay.nodes[0].port.onmessage!(new MessageEvent('message', { data: { channels: [samples], startFrame: 0 } }))
  let finishSave!: () => void
  const save = async () => {
    const clip = await state.clipBuffer()
    assert(clip)
    await new Promise<void>(resolve => { finishSave = resolve })
    return new Uint8Array(await clip.blob.arrayBuffer())
  }
  const saving = save()
  await flush()

  replay.setOutput('speakers')
  replay.deviceChange()
  let finishOpen!: () => void
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finishOpen = resolve }))
  await replay.advance(1500)
  assert.equal(replay.render('system').isRequestingMic, true)
  finishSave()
  assert.deepEqual(await saving, encodePcmWav([samples], 48_000))
  finishOpen()
  await flush()
  replay.assertCurrentOutput()
})

test('an automatic restart that starts before the change still gets a quiet reconnect', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.tracks[0].dispatchEvent(new Event('ended'))
  let finish!: () => void
  replay.finishDisplayOpen.mock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  await replay.advance(1500)
  replay.setOutput('speakers')
  replay.deviceChange()
  finish()
  await flush()
  await replay.advance(1500)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
})

test('an automatic restart before the default output settles keeps the quiet reconnect', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.tracks[0].dispatchEvent(new Event('ended'))
  await replay.advance(1000)
  replay.deviceChange()
  await replay.advance(500)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].boundOutput, 'headphones')
  await replay.advance(500)
  replay.setOutput('speakers')
  await replay.advance(500)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
})

test('a manual start before the default output settles keeps the quiet reconnect', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.deviceChange()
  await replay.advance(500)
  assert.equal(await state.startListening(), true)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  assert.equal(replay.tracks[1].boundOutput, 'headphones')

  await replay.advance(500)
  replay.setOutput('speakers')
  await replay.advance(499)
  assert.equal(replay.getDisplayMedia.mock.callCount(), 2)
  await replay.advance(1)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
})

test('manual Start cancels a queued automatic restart and uses the current output', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.tracks[0].dispatchEvent(new Event('ended'))
  replay.setOutput('speakers')
  replay.deviceChange()
  assert.deepEqual([...replay.timers.values()], [1500, 1500])
  assert.equal(await state.startListening(), true)
  assert.deepEqual([...replay.timers.values()], [1500])
  await replay.advance(5000)
  replay.assertCurrentOutput()
  assert.equal(replay.getDisplayMedia.mock.callCount(), 3)
  assert.equal(replay.timers.size, 0)
})

test('the restarted message timeout leaves a newer error visible', async t => {
  const replay = fixture(t)
  const state = replay.render('system')
  await flush()
  replay.tracks[0].dispatchEvent(new Event('ended'))
  await replay.advance(1500)
  assert.equal(replay.render('system').error, 'Audio capture restarted.')

  assert.equal(await state.clipBuffer(), null)
  const error = 'Nothing in the replay buffer yet. Keep the audio playing for a moment.'
  assert.equal(replay.render('system').error, error)
  await replay.advance(4000)
  assert.equal(replay.render('system').error, error)
})

test('only the latest automatic restart clears its own success message', async t => {
  const replay = fixture(t)
  replay.render('system')
  await flush()
  replay.tracks[0].dispatchEvent(new Event('ended'))
  await replay.advance(1500)
  replay.tracks[1].dispatchEvent(new Event('ended'))
  await replay.advance(4000)
  assert.equal(replay.render('system').error, 'Audio capture restarted.')
  await replay.advance(1500)
  assert.equal(replay.render('system').error, null)
})

for (const source of ['microphone', 'virtual'] as const) {
  test(`${source} capture ignores devicechange`, async t => {
    const replay = fixture(t)
    replay.render(source)
    await flush()
    replay.setOutput('speakers')
    replay.deviceChange()
    await replay.advance(30_000)
    assert.equal(replay.render(source).isListening, true)
    assert.equal(replay.getUserMedia.mock.callCount(), 1)
    assert.equal(replay.getDisplayMedia.mock.callCount(), 0)
    assert.equal(replay.subscribe.mock.callCount(), 0)
    assert.equal(replay.enumerateDevices.mock.callCount(), 0)
  })
}
