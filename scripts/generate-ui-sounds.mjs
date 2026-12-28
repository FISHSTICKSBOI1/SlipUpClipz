import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SAMPLE_RATE = 48_000
const PEAK = Math.round(32_767 * 10 ** (-9 / 20))
const TAU = 2 * Math.PI
const SOUNDS_DIR = new URL('../src/assets/sounds/', import.meta.url)

function addTone(samples, envelope, { at = 0, duration, from, to = from, partials, attack, release, decay }) {
  const offset = Math.round(at * SAMPLE_RATE)
  const frames = Math.round(duration * SAMPLE_RATE)
  for (let frame = 0; frame < frames; frame++) {
    const time = frame / SAMPLE_RATE
    const remaining = (frames - 1 - frame) / SAMPLE_RATE
    const fade = Math.min(1, time / attack, remaining / release)
    const gain = (0.5 - 0.5 * Math.cos(Math.PI * fade)) * Math.exp(-decay * time)
    const phase = TAU * time * (from + (to - from) * time / (2 * duration))
    const tone = partials.reduce((sum, amplitude, harmonic) =>
      sum + amplitude * Math.sin((harmonic + 1) * phase), 0)
    samples[offset + frame] += gain * tone
    envelope[offset + frame] += gain
  }
}

function renderWave(duration, tones) {
  const samples = new Float64Array(Math.round(duration * SAMPLE_RATE))
  const envelope = new Float64Array(samples.length)
  for (const tone of tones) addTone(samples, envelope, tone)

  // Apply the DC correction through the envelope so the endpoints stay silent.
  const dc = samples.reduce((sum, value) => sum + value, 0) / envelope.reduce((sum, value) => sum + value, 0)
  let peak = 0
  for (let frame = 0; frame < samples.length; frame++) {
    samples[frame] -= dc * envelope[frame]
    peak = Math.max(peak, Math.abs(samples[frame]))
  }

  const dataBytes = samples.length * 2
  const wave = Buffer.alloc(44 + dataBytes)
  wave.write('RIFF', 0)
  wave.writeUInt32LE(wave.length - 8, 4)
  wave.write('WAVEfmt ', 8)
  wave.writeUInt32LE(16, 16)
  wave.writeUInt16LE(1, 20) // PCM
  wave.writeUInt16LE(1, 22) // Mono
  wave.writeUInt32LE(SAMPLE_RATE, 24)
  wave.writeUInt32LE(SAMPLE_RATE * 2, 28)
  wave.writeUInt16LE(2, 32)
  wave.writeUInt16LE(16, 34)
  wave.write('data', 36)
  wave.writeUInt32LE(dataBytes, 40)
  for (let frame = 0; frame < samples.length; frame++) {
    wave.writeInt16LE(Math.round(samples[frame] * PEAK / peak), 44 + frame * 2)
  }
  return wave
}

export function generateUISounds() {
  const chime = { partials: [1, 0.15, 0.04], attack: 0.008, release: 0.045, decay: 10 }
  const tick = { duration: 0.10, partials: [1, 0.16], attack: 0.005, release: 0.018, decay: 27 }
  return {
    'clip-saved.wav': renderWave(0.42, [
      { ...chime, duration: 0.22, from: 659.25 },
      { ...chime, at: 0.12, duration: 0.30, from: 880 },
    ]),
    'toggle-on.wav': renderWave(tick.duration, [{ ...tick, from: 720, to: 1120 }]),
    'toggle-off.wav': renderWave(tick.duration, [{ ...tick, from: 1120, to: 720 }]),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  for (const [name, wave] of Object.entries(generateUISounds())) {
    writeFileSync(new URL(name, SOUNDS_DIR), wave)
  }
}
