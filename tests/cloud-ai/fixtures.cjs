'use strict'

// TEST ONLY. No durable store, identity provider, consent verifier or real GPU.
const { createHash } = require('node:crypto')
const { createCloudService, CloudError } = require('../../netlify/lib/cloud-ai/service.cjs')
const { inspectWav } = require('../../netlify/lib/cloud-ai/wav.cjs')

function createMemoryRepository() {
  let state = { accounts: new Map(), receipts: new Map(), jobs: new Map(), requestKeys: new Map(),
    references: new Map(), consents: new Map(), ledger: [] }
  let tail = Promise.resolve()
  return {
    transaction(fn) {
      const next = tail.then(() => {
        const draft = structuredClone(state)
        const result = fn(draft)
        if (result?.then) throw new Error('Test transactions must be synchronous')
        state = draft
        return structuredClone(result)
      })
      tail = next.catch(() => {})
      return next
    },
    snapshot() { return structuredClone(state) },
  }
}
function wav(durationMs = 1000) {
  const b = Buffer.alloc(44 + durationMs * 48)
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(24000, 24); b.writeUInt32LE(48000, 28); b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40)
  return b
}
function deferred() {
  let resolve, reject
  const promise = new Promise((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}
function completedExecution(request, bytes = wav()) {
  return { wav: bytes, completion: { executionId: request.executionId, terminal: true, fenced: true, durable: true } }
}
async function fixture(options = {}) {
  let clock = 1_000_000
  const now = () => clock
  const repository = createMemoryRepository()
  const references = new Map(), outputs = new Map(), receipts = new Map()
  const calls = []
  const media = {
    async inspectReference(id, owner) {
      const ref = references.get(id)
      if (!ref || ref.owner !== owner) return null
      return { ...inspectWav(ref.wav, { reference: true }), owner, immutable: true,
        sha256: createHash('sha256').update(ref.wav).digest('hex'), expiresAt: now() + 600_000 }
    },
    async putOutput(id, bytes, expiresAt, { writeId, objectKey, owner } = {}) {
      inspectWav(bytes)
      outputs.set(id, { wav: Buffer.from(bytes), expiresAt })
      return { writeId, objectKey, owner, sha256: createHash('sha256').update(bytes).digest('hex'),
        durable: true, closed: true }
    },
    async readOutput(id) {
      const output = outputs.get(id)
      if (!output || output.expiresAt <= now()) throw new CloudError('output_unavailable', 410)
      return Buffer.from(output.wav)
    },
    async deleteReference(id) { references.delete(id) },
    async deleteOutput(id) { outputs.delete(id) },
  }
  const provider = { async generate(request) { calls.push(request); return completedExecution(request) } }
  const dependencies = { repository, media, provider, now, policy: options.policy,
    async authenticate(token) {
      if (!['alice-token', 'bob-token'].includes(token)) throw new Error('private auth details')
      return { subject: token.split('-')[0], expiresAt: now() + 60_000, cloudAllowed: true }
    },
    async verifyPurchase(proof) { return receipts.get(proof) },
  }
  const service = createCloudService(dependencies)
  async function purchase(owner = 'alice', credits = 10, transactionId = 'purchase-1', providerName = 'stripe') {
    const proof = `verified-${owner}-${transactionId}`
    receipts.set(proof, { owner, credits, provider: providerName, transactionId, status: 'paid' })
    return service.grantPurchase(proof)
  }
  async function request(suffix = '1', owner = 'alice') {
    const referenceId = `${owner}-reference-${suffix}`, consentId = `${owner}-consent-${suffix}`
    references.set(referenceId, { owner, wav: wav() })
    const ref = await media.inspectReference(referenceId, owner)
    await repository.transaction(state => state.consents.set(consentId, {
      owner, referenceSha256: ref.sha256, status: 'verified', scope: 'voice-cloning',
      evidenceId: 'test-challenge-evidence', expiresAt: now() + 3_600_000,
    }))
    return { idempotencyKey: `request-${suffix}`, referenceId, consentId, text: 'Hello there.', refText: 'My sample.' }
  }
  return { service, repository, media, provider, calls, receipts, references, outputs,
    dependencies, purchase, request, now, advance(ms) { clock += ms } }
}

module.exports = { fixture, wav, deferred, createMemoryRepository, completedExecution }
