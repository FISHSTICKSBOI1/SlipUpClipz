'use strict'

const { createHash } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:https')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { loadProductionDatabaseConfig } = require('../../../netlify/lib/cloud-ai/database-config.cjs')
const { createVerifiedCloudHandler } = require('../../../netlify/lib/cloud-ai/http.cjs')
const { createPostgresRepository } = require('../../../netlify/lib/cloud-ai/pg/repository.cjs')
const { createBrokerOutputMedia } = require('../../../netlify/lib/cloud-ai/private-audio.cjs')
const { createCloudService } = require('../../../netlify/lib/cloud-ai/service.cjs')
const { loadConfig, urlHost, LOCAL_SUBJECT, DEV_AUDIENCE } = require('./config.cjs')
const { createLocalKey, createBearerVerifier } = require('./bearer.cjs')
const { openPostgres, devCreditIntake, devGrantSource, grantDevCredits } = require('./postgres.cjs')
const { createMockProvider, syntheticWav } = require('./mock-provider.cjs')
const { createTls } = require('./tls.cjs')

const referenceUpload = /^\/cloud-ai\/references\/[a-zA-Z0-9_-]{1,100}$/
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const jsonFailure = (statusCode, error) => ({ statusCode, headers: { 'Content-Type': 'application/json',
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, body: JSON.stringify({ error }) })

function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    const chunks = []
    let length = 0
    req.on('data', chunk => {
      length += chunk.length
      if (length > limit) {
        req.pause()
        resolve(null)
      } else chunks.push(chunk)
    })
    req.once('end', () => resolve(Buffer.concat(chunks, length)))
    req.once('error', reject)
    req.once('aborted', () => reject(new Error('request_aborted')))
  })
}

async function startDevServer({ argv = [], env = process.env, signal } = {}) {
  const config = loadConfig(argv, env)
  signal?.throwIfAborted()
  const temp = realpathSync(tmpdir())
  const root = realpathSync(mkdtempSync(join(temp, 'slipup-cloud-ai-dev-')))
  const controller = new AbortController()
  const shutdown = controller.signal
  const requests = new Set(), jobs = new Map()
  let pg, repository, server, timer, sweeping, closing
  function close() {
    return closing ??= (async () => {
      controller.abort()
      clearInterval(timer)
      try {
        if (server?.listening) {
          const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
          server.closeAllConnections()
          await closed
        }
        await Promise.allSettled([...requests, ...jobs.values(), sweeping])
        await repository?.close()
      } finally {
        // Remove only the disposable directory created by this invocation.
        await pg?.close()
        if (dirname(root) !== temp || realpathSync(root) !== root) throw new Error('unsafe_dev_cleanup_path')
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 })
      }
    })()
  }
  try {
    const tls = createTls(root, config.openssl)
    const tokenKeyPath = join(root, 'mint-key.json')
    const publicKey = createLocalKey(tokenKeyPath)
    const referencePath = join(root, 'synthetic-reference.wav')
    const reference = syntheticWav(660)
    const referenceSha256 = hash(reference)
    writeFileSync(referencePath, reference, { flag: 'wx' })
    signal?.throwIfAborted()
    pg = await openPostgres({ root, bin: config.bin, host: config.dbHost, credits: config.credits, signal })
    try {
      repository = createPostgresRepository({ config: loadProductionDatabaseConfig('runtime', { env: pg.env }),
        mediaKey: pg.mediaKey, privateReferences: true, creditIntake: devCreditIntake(), additionalGrantSource: devGrantSource })
    } finally { pg.mediaKey.fill(0) }
    const verifyBearer = createBearerVerifier({ publicKey, auth0: config.auth0, resolveAccount: repository.resolveAccount })
    const subject = config.auth0?.subject ?? LOCAL_SUBJECT
    const { grantId } = await grantDevCredits(repository, {
      source: 'dev', accountId: await repository.resolveAccount(subject), credits: config.credits,
    })
    const creditSource = await pg.readGrantSource(grantId)
    if (creditSource !== 'dev') throw new Error('invalid_dev_seed_source')
    const provider = createMockProvider({ delayMs: config.delayMs, failGeneration: config.failGeneration, shutdown,
      readReference: request => service.readReferenceForExecution(request) })
    const service = createCloudService({ repository, provider, referenceStorage: repository.privateAudio,
      media: createBrokerOutputMedia(repository.privateAudio) })
    const handleCloudAi = createVerifiedCloudHandler({ service, enabled: true })
    function sweep() {
      if (shutdown.aborted || sweeping) return
      sweeping = service.sweep().then(() => repository.maintain({
        at: Date.now(), signal: shutdown, limit: 20, metadataRetentionMs: 90 * 86_400_000,
      })).catch(() => {}).finally(() => { sweeping = undefined })
    }
    function dispatch(id) {
      if (shutdown.aborted || jobs.has(id)) return
      jobs.set(id, service.runJob(id).catch(() => {}).finally(() => { jobs.delete(id); sweep() }))
    }
    let authority
    async function route(req) {
      if (req.headers.host !== authority || !/^\/(?!\/)/.test(req.url))
        return jsonFailure(404, 'not_found')
      let identity
      try {
        const authorization = req.headersDistinct.authorization
        identity = await verifyBearer(authorization?.length === 1 && authorization[0])
      } catch (error) {
        if (error.message === 'token_expired') return jsonFailure(401, 'token_expired')
        if (error.message === 'unauthenticated') return jsonFailure(401, 'unauthenticated')
        return jsonFailure(503, 'cloud_unavailable')
      }
      const url = new URL(req.url, `https://${authority}`)
      if (url.host !== authority) return jsonFailure(404, 'not_found')
      const path = url.pathname
      const event = { path, httpMethod: req.method,
        queryStringParameters: { idempotencyKey: url.searchParams.get('idempotencyKey') } }
      if (!identity.scopes.includes('cloud-ai:generate') && /^\/cloud-ai\/(references|jobs)(?:\/|$)/.test(path))
        return handleCloudAi(event, identity)
      if (req.method === 'POST') {
        const audio = referenceUpload.test(path)
        const limit = audio ? 1048576 : path === '/cloud-ai/jobs' ? 4096 : 1024
        const bytes = await readBody(req, limit)
        if (!bytes) {
          const result = jsonFailure(413, 'body_too_large')
          result.headers.Connection = 'close'
          return result
        }
        if (audio && hash(bytes) !== referenceSha256) return jsonFailure(400, 'invalid_audio')
        event.body = bytes.toString(audio ? 'base64' : 'utf8')
        event.isBase64Encoded = audio
      }
      const result = await handleCloudAi(event, identity)
      if (path === '/cloud-ai/jobs' && req.method === 'POST' && result.statusCode === 200) {
        const { id, status } = JSON.parse(result.body)
        if (status === 'queued') dispatch(id)
      }
      return result
    }
    server = createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2', requestTimeout: 15000,
      headersTimeout: 5000 }, (req, res) => {
      const pending = route(req).catch(() => jsonFailure(503, 'cloud_unavailable')).then(result => {
        if (res.destroyed) return
        res.writeHead(result.statusCode, result.headers)
        res.end(result.isBase64Encoded ? Buffer.from(result.body, 'base64') : result.body)
      }).catch(() => res.destroy()).finally(() => requests.delete(pending))
      requests.add(pending)
    })
    server.listen({ host: config.bind, port: config.port, exclusive: true })
    await once(server, 'listening')
    const origin = new URL(`https://${urlHost(config.bind)}:${server.address().port}`)
    authority = origin.host
    signal?.throwIfAborted()
    timer = setInterval(sweep, 2000)
    timer.unref()
    return { baseUrl: origin.origin, caPath: tls.caPath, tokenKeyPath, referencePath,
      referenceSha256, audience: DEV_AUDIENCE, subject, seededCredits: config.credits, creditSource, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function main() {
  const stopped = new AbortController()
  const stop = () => stopped.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const { close, ...details } = await startDevServer({ argv: process.argv.slice(2), signal: stopped.signal })
    process.stdout.write(JSON.stringify(details) + '\n')
    if (!stopped.signal.aborted) await once(stopped.signal, 'abort')
    await close()
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (require.main === module) main().catch(error => {
  const code = error.name === 'AbortError' ? null : /^[a-z][a-z0-9_]{3,65}$/.test(error.message)
    ? error.message : 'dev_server_start_or_shutdown_failed'
  if (code) { process.stderr.write(code + '\n'); process.exitCode = 1 }
})

module.exports = { startDevServer }
