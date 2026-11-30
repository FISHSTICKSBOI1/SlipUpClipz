'use strict'

const { setTimeout: delay } = require('node:timers/promises')

function syntheticWav(frequency = 440) {
  const rate = 24000, samples = rate * 1.5, dataLength = samples * 2
  const wav = Buffer.alloc(44 + dataLength)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataLength, 40)
  for (let i = 0; i < samples; i++)
    wav.writeInt16LE(Math.round(8192 * Math.sin(2 * Math.PI * frequency * i / rate)), 44 + i * 2)
  return wav
}

const proof = (executionId, disposition) => ({ executionId, disposition, terminal: true, fenced: true, durable: true })

function createMockProvider({ delayMs, failGeneration, readReference, shutdown }) {
  const executions = new Map()
  return Object.freeze({
    async generate(request) {
      const { executionId, signal } = request
      if (executions.has(executionId)) return { completion: proof(executionId, 'absent_fenced') }
      const controller = new AbortController()
      const abort = AbortSignal.any([controller.signal, signal, shutdown])
      const work = (async () => {
        try {
          await readReference({ ...request, signal: abort })
          await delay(delayMs, undefined, { signal: abort })
          if (failGeneration) return { status: 'failed', completion: proof(executionId, 'terminal') }
          return { status: 'succeeded', wav: syntheticWav(), completion: proof(executionId, 'terminal') }
        } catch {
          return { status: 'failed', completion: proof(executionId, abort.aborted ? 'absent_fenced' : 'terminal') }
        }
      })()
      executions.set(executionId, { controller, work })
      try { return await work } finally { executions.set(executionId, null) }
    },
    async reconcile({ executionId }) {
      const execution = executions.get(executionId)
      execution?.controller.abort()
      await execution?.work
      executions.set(executionId, null)
      // The process owns this cluster. A restart creates a new DB and execution namespace.
      return proof(executionId, 'absent_fenced')
    },
  })
}

module.exports = { syntheticWav, createMockProvider }
