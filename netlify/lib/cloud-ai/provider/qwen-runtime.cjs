'use strict'

const { error } = require('./protocol.cjs')
const { digest, PROFILE } = require('./profile.cjs')
const { inspectWav } = require('../wav.cjs')

// Trusted launcher owns isolated mounts, bounded I/O, and process-tree fencing.
// The worker's stdout is an output-integrity claim, never termination proof.
function createQwenRuntime({ launch, stopAndFence, revision } = {}) {
  if (typeof launch !== 'function' || typeof stopAndFence !== 'function' ||
      typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) throw error('controller_configuration')
  return Object.freeze({
    stopAndFence: binding => stopAndFence(binding),
    async run({ jobId, executionId, workerId, epoch, fingerprint, deadline, text, refText, reference, referenceSha256, signal }) {
      const input = Buffer.from(JSON.stringify({ text, refText, referenceSha256 }))
      if (input.length > 4096) throw error('controller_invalid_submission')
      const result = await launch({ jobId, executionId, workerId, epoch, fingerprint, deadline, profile: PROFILE,
        input, reference, signal })
      if (result?.exitCode !== 0 || !Buffer.isBuffer(result.stdout) || result.stdout.length > 16384 ||
          !(result.wav instanceof Uint8Array) || result.wav.byteLength > 12 * 1024 * 1024) {
        throw error('controller_invalid_receipt')
      }
      const bytes = Buffer.from(result.wav)
      try {
        inspectWav(bytes)
        const [ready, generated, ...extra] = result.stdout.toString('utf8').split(/\r?\n/)
          .map(line => line.trim()).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
        if (extra.length || ready?.status !== 'ready' || generated?.status !== 'generated' ||
            ready.revision !== revision || generated.revision !== revision ||
            generated.sha256 !== digest(bytes) || generated.size !== bytes.length) throw Error()
      } catch { throw error('controller_invalid_receipt') }
      return bytes
    },
  })
}

module.exports = { createQwenRuntime }
