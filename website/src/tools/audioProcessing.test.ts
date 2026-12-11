import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeWav, measureLevels, trimAudio } from './audioProcessing'

const edit = { sampleRate: 4, start: 0, end: 1, fadeIn: 0, fadeOut: 0, normalize: false }

test('trim copies the selected frames from each channel without changing the source', () => {
  const left = Float32Array.of(-1, -.5, .5, 1)
  const right = Float32Array.of(.25, 0, -.25, 0)
  const result = trimAudio([left, right], { ...edit, start: .25, end: .75 })
  assert.deepEqual(result, [Float32Array.of(-.5, .5), Float32Array.of(0, -.25)])
  assert.deepEqual(left, Float32Array.of(-1, -.5, .5, 1))
  assert.throws(() => trimAudio([left], { ...edit, start: .75, end: .75 }), RangeError)
  assert.throws(() => trimAudio([left, right.slice(0, 1)], edit), RangeError)
})

test('fades reach zero on the edges and multiply when they overlap', () => {
  const channel = Float32Array.of(1, 1, 1, 1)
  assert.deepEqual(trimAudio([channel], { ...edit, fadeIn: .75, fadeOut: .75 })[0], Float32Array.of(0, .5, .5, 0))
  assert.deepEqual(trimAudio([channel], { ...edit, fadeIn: .25 })[0], Float32Array.of(0, 1, 1, 1))
})

test('peak normalization uses one gain across channels after fades and leaves silence intact', () => {
  const left = Float32Array.of(1, .5, 0, 0)
  const right = Float32Array.of(0, .25, 0, 0)
  const [a, b] = trimAudio([left, right], { ...edit, fadeIn: .25, normalize: true })
  assert.equal(a[0], 0)
  assert.ok(Math.abs(a[1] - 10 ** (-1 / 20)) < 1e-7)
  assert.equal(b[1], a[1] / 2)
  assert.deepEqual(trimAudio([new Float32Array(4)], { ...edit, normalize: true })[0], new Float32Array(4))
})

test('16-bit PCM WAV includes RIFF fields and interleaves clamped stereo samples', () => {
  const wav = encodeWav([Float32Array.of(-2, 0), Float32Array.of(2, -.5)], 48_000)
  const view = new DataView(wav)
  const tag = (offset: number) => new TextDecoder().decode(new Uint8Array(wav, offset, 4))
  assert.equal(wav.byteLength, 52)
  assert.deepEqual([0, 8, 12, 36].map(tag), ['RIFF', 'WAVE', 'fmt ', 'data'])
  assert.equal(view.getUint32(4, true), 44)
  assert.equal(view.getUint32(16, true), 16)
  assert.equal(view.getUint16(20, true), 1)
  assert.equal(view.getUint16(22, true), 2)
  assert.equal(view.getUint32(24, true), 48_000)
  assert.equal(view.getUint32(28, true), 192_000)
  assert.equal(view.getUint16(32, true), 4)
  assert.equal(view.getUint16(34, true), 16)
  assert.equal(view.getUint32(40, true), 8)
  assert.deepEqual([44, 46, 48, 50].map((offset) => view.getInt16(offset, true)), [-32768, 32767, 0, -16384])
})

test('dBFS reports peak, RMS, silence, and full-scale clipping', () => {
  const reading = measureLevels(Float32Array.of(.5, 0, -.5, 0))
  assert.ok(Math.abs(reading.peakDbfs - (-6.0206)) < .0001)
  assert.ok(Math.abs(reading.rmsDbfs - (-9.0309)) < .0001)
  assert.equal(reading.clipping, false)
  assert.deepEqual(measureLevels(new Float32Array(4)), { peakDbfs: -Infinity, rmsDbfs: -Infinity, clipping: false })
  assert.deepEqual(measureLevels(Float32Array.of(-1, 1)), { peakDbfs: 0, rmsDbfs: 0, clipping: true })
})
