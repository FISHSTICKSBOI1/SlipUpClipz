'use strict'

// Loaded only by the separate localhost Vite preview and offline tests.
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture, completedExecution } = require('./fixtures.cjs')
const { createHash } = require('node:crypto')
const { createCloudAiClient, CloudDesktopError } = require('../../electron/cloudAiClient.ts')

const jsonReply = (statusCode, body) => ({
  statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
})

async function createDesktopPreview(sample, schedule = run => setTimeout(run, 900)) {
  const f = await fixture()
  await f.purchase()
  f.provider.generate = async request => completedExecution(request, sample)
  const handle = createCloudHandler({ service: f.service, enabled: true })
  const jobs = new Map()
  let sequence = 0
  let submitting = false
  const sampleDigest = createHash('sha256').update(sample).digest('hex')
  const client = createCloudAiClient({
    enabled: true,
    session: () => ({ token: 'alice-token', expiresAt: Date.now() + 60_000 }),
    async authorizeReference(_session, digest) {
      if (digest !== sampleDigest) throw new CloudDesktopError('verified_permission_required')
      // Fixture identity and consent evidence are scoped to the trusted synthetic WAV.
      const { referenceId, consentId } = await f.request(String(++sequence))
      f.references.delete(referenceId)
      await f.repository.transaction(state => {
        state.consents.get(consentId).referenceSha256 = sampleDigest
      })
      return { referenceId, consentId, sha256: digest, expiresAt: Date.now() + 60_000 }
    },
    async stageReference(_session, grant, bytes) {
      f.references.set(grant.referenceId, { owner: 'alice', wav: Buffer.from(bytes) })
    },
    async releaseUnclaimed(_session, grant) {
      await f.repository.transaction(state => {
        if (state.references.has(grant.referenceId)) return
        state.consents.delete(grant.consentId)
        f.references.delete(grant.referenceId)
      })
    },
    async request({ method, path, body, headers }) {
      const reply = await handle({ httpMethod: method, path, body, headers })
      return new Response(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body,
        { status: reply.statusCode, headers: reply.headers })
    },
  })
  return async (method, path, consent = false) => {
    try {
      if (path === '/cloud-ai/balance' && method === 'GET') return jsonReply(200, await client.balance())
      if (path === '/cloud-ai/jobs' && method === 'POST') {
        if (!consent) return jsonReply(403, { error: 'cloud_consent_required' })
        if (submitting || jobs.size >= 30) return jsonReply(409, { error: 'preview_busy' })
        submitting = true
        try {
          // The browser cannot submit user audio, consent, text or credit amounts.
          const job = await client.submit({ consent, audioWav: sample, text: 'Hello there.', refText: 'The little paper boat sailed across the quiet pond.' })
          jobs.set(job.id, schedule(() => f.service.runJob(job.id).catch(() => {})))
          return jsonReply(200, job)
        } finally { submitting = false }
      }
      const match = /^\/cloud-ai\/jobs\/([a-zA-Z0-9_-]{1,100})(\/audio)?$/.exec(path)
      if (match && jobs.has(match[1])) {
        const id = match[1]
        if (method === 'DELETE' && !match[2]) {
          const cancelled = await client.cancel(id)
          clearTimeout(jobs.get(id))
          return jsonReply(200, cancelled)
        }
        if (method === 'GET' && !match[2]) return jsonReply(200, await client.status(id))
        if (method === 'GET' && match[2]) return {
          statusCode: 200, headers: { 'Content-Type': 'audio/wav' }, isBase64Encoded: true,
          body: Buffer.from(await client.audio(id)).toString('base64'),
        }
      }
      return jsonReply(404, { error: 'not_found' })
    } catch (error) {
      return jsonReply(error instanceof CloudDesktopError ? error.status ?? 503 : 503, {
        error: error instanceof CloudDesktopError ? error.code : 'cloud_unavailable',
      })
    }
  }
}

module.exports = { createDesktopPreview }
