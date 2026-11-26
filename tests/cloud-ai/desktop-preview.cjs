'use strict'

// Loaded only by the separate localhost Vite preview and offline tests.
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture, completedExecution } = require('./fixtures.cjs')
const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
const { requestDigest } = require('../../netlify/lib/cloud-ai/references.cjs')
const { createPrivateReferenceStore } = require('./private-reference-store.cjs')
const { createHash } = require('node:crypto')
const { createCloudAiClient, CloudDesktopError } = require('../../electron/cloudAiClient.ts')
const { createCloudAiPilotReferencePorts } = require('../../electron/cloudAiPilotReferences.ts')
const { attachSharedGpuState, createSharedGpuSimulation } = require('./shared-gpu-simulation.cjs')

const jsonReply = (statusCode, body) => ({
  statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
})

async function createDesktopPreview(sample, schedule = run => setTimeout(run, 900), shared = false, clock = Date.now,
  prepareTransport) {
  const f = await fixture()
  await f.purchase()
  if (shared) attachSharedGpuState(f.repository, clock)
  const sharedProvider = shared && createSharedGpuSimulation({
    now: clock,
    launch(observation, now) {
      const elapsed = now - observation.at
      if (elapsed < 800) return { phase: 'allocating' }
      if (elapsed < 2600) return { phase: 'downloading', downloadPercent: Math.floor((elapsed - 800) / 18) }
      return { phase: elapsed < 3300 ? 'initializing' : 'ready' }
    },
    async generate(request) {
      await service.readReferenceForExecution({ ...request, sha256: request.referenceSha256 })
      return sample
    },
  })
  const service = createCloudService({ ...f.dependencies, referenceStorage: createPrivateReferenceStore(),
    ...(shared && { now: clock, provider: sharedProvider,
      async authenticate(token) {
        const identity = await f.dependencies.authenticate(token)
        return { ...identity, expiresAt: clock() + 60_000 }
      },
      sharedGpu: { gpuClass: 'synthetic-4090', hourlyMicros: 440_000, dailyBudgetMicros: 1_000_000 } }) })
  const now = shared ? clock : f.now
  f.provider.generate = async request => {
    await service.readReferenceForExecution({ ...request, sha256: request.referenceSha256 })
    return completedExecution(request, sample)
  }
  const handle = createCloudHandler({ service, enabled: true })
  const httpsRequest = prepareTransport && await prepareTransport(handle)
  const jobs = new Map()
  let sequence = 0
  let submitting = false
  const sampleDigest = createHash('sha256').update(sample).digest('hex')
  const text = 'Hello there.'
  const refText = 'The little paper boat sailed across the quiet pond.'
  let referencePorts
  if (httpsRequest) {
    const consentId = 'packaged-pilot-consent'
    const approved = requestDigest({ text, refText })
    await f.repository.transaction(state => state.consents.set(consentId, {
      owner: 'alice', referenceSha256: sampleDigest, requestDigest: approved,
      status: 'verified', scope: 'voice-cloning', evidenceId: 'trusted-synthetic-preview',
      expiresAt: now() + 60_000,
    }))
    referencePorts = createCloudAiPilotReferencePorts(httpsRequest,
      [{ account: 'alice', consentId, sha256: sampleDigest, requestDigest: approved }])
  }
  const client = createCloudAiClient({
    enabled: true,
    session: () => ({ token: 'alice-token', account: 'alice', expiresAt: Date.now() + 60_000 }),
    async authorizeReference(session, digest) {
      if (digest !== sampleDigest) throw new CloudDesktopError('verified_permission_required')
      // Fixture identity and consent evidence are scoped to the trusted synthetic WAV.
      const consentId = `preview-consent-${++sequence}`
      const approved = requestDigest({ text, refText })
      await f.repository.transaction(state => state.consents.set(consentId, {
        owner: 'alice', referenceSha256: sampleDigest, requestDigest: approved,
        status: 'verified', scope: 'voice-cloning', evidenceId: 'trusted-synthetic-preview',
        expiresAt: now() + 60_000,
      }))
      const grant = await service.authorizeReference(session.token, { consentId, sha256: digest, requestDigest: approved })
      // The desktop compares expiry to the wall clock even in clock-driven tests.
      return { ...grant, expiresAt: Date.now() + grant.expiresAt - now() }
    },
    async stageReference(session, grant, bytes, signal) {
      await service.stageReference(session.token, grant.referenceId, bytes, { signal })
    },
    async releaseUnclaimed(session, grant) {
      await service.releaseUnclaimed(session.token, grant.referenceId)
      await service.sweep()
    },
    ...referencePorts,
    request: httpsRequest ?? (async ({ method, path, body, headers }) => {
      const reply = await handle({ httpMethod: method, path, body, headers })
      return new Response(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body,
        { status: reply.statusCode, headers: reply.headers })
    }),
  })
  const dispatch = async (method, path, consent = false) => {
    try {
      if (shared && path === '/cloud-ai/capacity' && ['GET', 'POST'].includes(method)) {
        await service.reconcileCapacity()
        return jsonReply(200, await client.capacity(method === 'POST'))
      }
      if (path === '/cloud-ai/balance' && method === 'GET') return jsonReply(200, await client.balance())
      if (path === '/cloud-ai/jobs' && method === 'POST') {
        if (!consent) return jsonReply(403, { error: 'cloud_consent_required' })
        if (submitting || jobs.size >= 30) return jsonReply(409, { error: 'preview_busy' })
        submitting = true
        try {
          // The browser cannot submit user audio, consent, text or credit amounts.
          const job = await client.submit({ consent, audioWav: sample, text, refText })
          jobs.set(job.id, schedule(() => (shared ? service.workOnce() : service.runJob(job.id)).catch(() => {})))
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
  if (shared) dispatch.reconcile = service.reconcileCapacity
  if (prepareTransport) dispatch.ipcClient = {
    ...client,
    async submit(input) {
      const job = await client.submit(input)
      await service.workOnce()
      return job
    },
  }
  return dispatch
}

module.exports = { createDesktopPreview }
