import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { generateUISounds } from './generate-ui-sounds.mjs'

const sounds = generateUISounds()
const rate = 48_000
const peakOf = samples => samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0)

for (const [name, duration] of Object.entries({
  'clip-saved.wav': 0.42,
  'toggle-on.wav': 0.10,
  'toggle-off.wav': 0.10,
})) {
  test(`${name} is reproducible mono PCM with a soft peak and silent ends`, () => {
    const wave = sounds[name]
    assert.deepEqual(wave, readFileSync(new URL(`../src/assets/sounds/${name}`, import.meta.url)))
    assert.equal(wave.toString('ascii', 0, 4), 'RIFF')
    assert.equal(wave.readUInt32LE(4), wave.length - 8)
    assert.equal(wave.toString('ascii', 8, 16), 'WAVEfmt ')
    assert.equal(wave.readUInt32LE(16), 16)
    assert.equal(wave.readUInt16LE(20), 1) // PCM
    assert.equal(wave.readUInt16LE(22), 1)
    assert.equal(wave.readUInt32LE(24), rate)
    assert.equal(wave.readUInt32LE(28), rate * 2)
    assert.equal(wave.readUInt16LE(32), 2)
    assert.equal(wave.readUInt16LE(34), 16)
    assert.equal(wave.toString('ascii', 36, 40), 'data')
    const frames = rate * duration
    assert.equal(wave.readUInt32LE(40), frames * 2)
    assert.equal(wave.length, 44 + frames * 2)

    const samples = Array.from({ length: frames }, (_, frame) => wave.readInt16LE(44 + frame * 2))
    const peak = peakOf(samples)
    assert.ok(Math.abs(20 * Math.log10(peak / 32_767) + 9) < 0.05)
    const mean = samples.reduce((sum, sample) => sum + sample, 0) / frames
    assert.ok(Math.abs(mean) < 0.1, `mean is ${mean} PCM counts`)
    assert.equal(samples[0], 0)
    assert.equal(samples.at(-1), 0)
    const fadeFrames = rate * 0.003
    assert.ok(peakOf(samples.slice(0, fadeFrames)) < peak * 0.85)
    assert.ok(peakOf(samples.slice(-fadeFrames)) < peak * 0.05)
  })
}

function pitchIn(wave, startMs, endMs) {
  const start = startMs * rate / 1000
  const end = endMs * rate / 1000
  let crossings = 0
  for (let frame = start; frame < end; frame++) {
    const offset = 44 + frame * 2
    if (wave.readInt16LE(offset - 2) <= 0 && wave.readInt16LE(offset) > 0) crossings++
  }
  return crossings * rate / (end - start)
}

test('clip saved has two distinct notes in ascending order', () => {
  const wave = sounds['clip-saved.wav']
  const first = pitchIn(wave, 30, 90)
  const second = pitchIn(wave, 240, 300)
  assert.ok(first > 620 && first < 700, `first note: ${first} Hz`)
  assert.ok(second > 840 && second < 920, `second note: ${second} Hz`)
})

test('toggle on rises and toggle off falls', () => {
  const on = sounds['toggle-on.wav']
  const off = sounds['toggle-off.wav']
  assert.ok(pitchIn(on, 60, 85) - pitchIn(on, 10, 35) >= 120)
  assert.ok(pitchIn(off, 10, 35) - pitchIn(off, 60, 85) >= 120)
})
