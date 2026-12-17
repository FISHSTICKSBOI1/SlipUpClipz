'use strict'

const { CloudError } = require('./domain.cjs')

/** Narrow canonical PCM format matching the desktop's audioClipToWav encoder.
 * Cloud worker outputs must use the same WAV layout. Reject containers we do not
 * understand rather than trusting MIME, claimed duration, or provider metadata.
 */
function inspectWav(bytes, { reference = false } = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 44 ||
    bytes.length > (reference ? 1024 * 1024 : 12 * 1024 * 1024)) throw new CloudError('invalid_audio')
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.readUInt32LE(4) !== b.length - 8 ||
    b.toString('ascii', 8, 16) !== 'WAVEfmt ' || b.readUInt32LE(16) !== 16 ||
    b.readUInt16LE(20) !== 1 || b.readUInt16LE(22) !== 1 || b.readUInt32LE(24) !== 24_000 ||
    b.readUInt32LE(28) !== 48_000 || b.readUInt16LE(32) !== 2 || b.readUInt16LE(34) !== 16 ||
    b.toString('ascii', 36, 40) !== 'data' || b.readUInt32LE(40) !== b.length - 44 ||
    b.length % 2 !== 0) throw new CloudError('invalid_audio')
  const durationMs = (b.length - 44) / 48
  if (durationMs <= 0 || (reference && (durationMs < 800 || durationMs > 7000))) throw new CloudError('invalid_audio')
  return { bytes: b.length, durationMs }
}

module.exports = { inspectWav }
