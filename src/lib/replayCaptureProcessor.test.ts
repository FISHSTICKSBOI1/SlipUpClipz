import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { runInNewContext } from 'node:vm'
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads'

type Block = { channels: Float32Array[]; startFrame: number }

function capture(t: TestContext) {
  const { port1, port2 } = new MessageChannel()
  t.after(() => { port1.close(); port2.close() })
  let processor!: { process(inputs: Float32Array[][]): boolean }
  const context = {
    currentFrame: 0,
    AudioWorkletProcessor: class { port = port1 },
    registerProcessor(name: string, Processor: new () => typeof processor) {
      assert.equal(name, 'replay-capture-processor')
      processor = new Processor()
    },
  }
  const script = readFileSync(new URL('../../public/worklets/replay-capture-processor.js', import.meta.url), 'utf8')
  runInNewContext(script, context)
  return {
    render(frames: number, channels: number) {
      const input = Array.from({ length: channels }, (_, side) =>
        Float32Array.from({ length: frames }, (_, index) => (context.currentFrame + index) * (side ? -1 : 1)))
      assert.equal(processor.process([input]), true)
      context.currentFrame += frames
    },
    read: () => receiveMessageOnPort(port2)?.message as Block | undefined,
  }
}

test('a stalled receiver drains all transferred stereo worklet blocks in order', t => {
  const recorder = capture(t)
  for (let quantum = 0; quantum < 32 * 6 + 1; quantum++) recorder.render(128, 2)
  for (let index = 0; index < 6; index++) {
    const block = recorder.read()!
    assert.equal(block.startFrame, index * 4096)
    assert.equal(block.channels.length, 2)
    for (const [side, samples] of block.channels.entries()) {
      const expected = Float32Array.from({ length: 4096 }, (_, at) => (block.startFrame + at) * (side ? -1 : 1))
      assert.deepEqual(samples, expected)
    }
  }
  assert.equal(recorder.read(), undefined)
})

test('partial batches preserve frames across render sizes and changes in channel count', t => {
  const recorder = capture(t)
  recorder.render(4000, 1)
  recorder.render(128, 1)
  recorder.render(128, 2)
  recorder.render(128, 0)
  recorder.render(4096, 1)

  for (const [startFrame, frames, channels] of [[0, 4096, 1], [4096, 32, 1], [4128, 128, 2], [4384, 4096, 1]]) {
    const block = recorder.read()!
    assert.equal(block.startFrame, startFrame)
    assert.equal(block.channels.length, channels)
    for (const [side, samples] of block.channels.entries()) {
      const expected = Float32Array.from({ length: frames }, (_, at) => (startFrame + at) * (side ? -1 : 1))
      assert.deepEqual(samples, expected)
    }
  }
  assert.equal(recorder.read(), undefined)
})
