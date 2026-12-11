type EditOptions = {
  sampleRate: number
  start: number
  end: number
  fadeIn: number
  fadeOut: number
  normalize: boolean
}

export function trimAudio(channels: readonly Float32Array[], options: EditOptions) {
  const { sampleRate, start, end, fadeIn, fadeOut, normalize } = options
  const from = Math.round(start * sampleRate)
  const to = Math.round(end * sampleRate)
  if (channels.length === 0 || from < 0 || to <= from || channels.some((channel) => to > channel.length)) {
    throw new RangeError('Choose a start and end within the audio.')
  }

  const frames = to - from
  const fadeInFrames = Math.min(frames, Math.round(fadeIn * sampleRate))
  const fadeOutFrames = Math.min(frames, Math.round(fadeOut * sampleRate))
  let peak = 0
  const edited = channels.map((channel) => {
    const output = channel.slice(from, to)
    for (let frame = 0; frame < frames; frame++) {
      // A one-frame fade still zeros the edge. Overlapping fades multiply.
      const inGain = fadeInFrames > 0 ? Math.min(1, frame / Math.max(1, fadeInFrames - 1)) : 1
      const outGain = fadeOutFrames > 0 ? Math.min(1, (frames - 1 - frame) / Math.max(1, fadeOutFrames - 1)) : 1
      output[frame] *= inGain * outGain
      peak = Math.max(peak, Math.abs(output[frame]))
    }
    return output
  })

  if (normalize && peak > 0) {
    const gain = 10 ** (-1 / 20) / peak
    for (const channel of edited) {
      for (let frame = 0; frame < frames; frame++) channel[frame] *= gain
    }
  }
  return edited
}

export function encodeWav(channels: readonly Float32Array<ArrayBufferLike>[], sampleRate: number) {
  const frames = channels[0]?.length ?? 0
  if (!frames || !channels.every((channel) => channel.length === frames)) {
    throw new RangeError('WAV channels must be nonempty and the same length.')
  }

  const blockAlign = channels.length * 2
  const dataSize = frames * blockAlign
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  // RIFF, WAVE, fmt and data chunk identifiers are written in byte order.
  view.setUint32(0, 0x52494646)
  view.setUint32(4, dataSize + 36, true)
  view.setUint32(8, 0x57415645)
  view.setUint32(12, 0x666d7420)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, channels.length, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  view.setUint32(36, 0x64617461)
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let frame = 0; frame < frames; frame++) {
    for (const channel of channels) {
      const sample = Math.max(-1, Math.min(1, channel[frame]))
      view.setInt16(offset, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  }
  return buffer
}

export function measureLevels(samples: Float32Array) {
  let peak = 0
  let sumOfSquares = 0
  for (const sample of samples) {
    peak = Math.max(peak, Math.abs(sample))
    sumOfSquares += sample * sample
  }
  const rms = samples.length ? Math.sqrt(sumOfSquares / samples.length) : 0
  return { peakDbfs: 20 * Math.log10(peak), rmsDbfs: 20 * Math.log10(rms), clipping: peak >= 1 }
}
