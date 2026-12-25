const BLOCK_FRAMES = 4096

class ReplayCaptureProcessor extends AudioWorkletProcessor {
  channels = []
  frames = 0
  startFrame = 0
  pendingBlocks = 0
  // A partial batch still transfers full-size backing buffers.
  maxPendingBlocks = Math.max(1, Math.floor(30 * sampleRate / BLOCK_FRAMES))

  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (data === 'ack' && this.pendingBlocks > 0) this.pendingBlocks -= 1
    }
  }

  flush() {
    if (!this.frames) return
    const channels = this.frames === BLOCK_FRAMES ? this.channels
      : this.channels.map(channel => channel.subarray(0, this.frames))
    this.port.postMessage({ channels, startFrame: this.startFrame }, channels.map(channel => channel.buffer))
    this.pendingBlocks += 1
    this.channels = []
    this.frames = 0
  }

  process([input]) {
    if (input.length !== this.channels.length) this.flush()
    const frames = input[0]?.length ?? 0
    for (let offset = 0; offset < frames;) {
      if (this.pendingBlocks >= this.maxPendingBlocks) break
      if (!this.frames) {
        this.channels = input.map(() => new Float32Array(BLOCK_FRAMES))
        this.startFrame = currentFrame + offset
      }
      const count = Math.min(BLOCK_FRAMES - this.frames, frames - offset)
      for (let channel = 0; channel < input.length; channel += 1) {
        const samples = count === frames ? input[channel] : input[channel].subarray(offset, offset + count)
        this.channels[channel].set(samples, this.frames)
      }
      this.frames += count
      offset += count
      if (this.frames === BLOCK_FRAMES) this.flush()
    }
    // The output stays silent. Only the port carries captured samples.
    return true
  }
}

registerProcessor('replay-capture-processor', ReplayCaptureProcessor)
