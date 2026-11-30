'use strict'

const { randomBytes, timingSafeEqual } = require('node:crypto')
const { writeFileSync, unlinkSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { Pool } = require('./node_modules/pg')
const { createCloudService } = require('./service.cjs')
const { CloudError, ACTIVE } = require('./domain.cjs')
const { listenPilotDesktop } = require('./pilot-loopback.cjs')
const { createPilotMedia } = require('./pilot-media.cjs')
const { createBrokerOutputMedia } = require('./private-audio-local.cjs')
const { createPostgresRepository } = require('./pg/repository.cjs')
const { fixture } = require('./provider/step5-job.cjs')
const { digest } = require('./provider/profile.cjs')
const { step5Windows } = require('./provider/log-attestation.cjs')
const { createStep6Pending, keyPattern, maxBody } = require('./step6-pending.cjs')

const consentId = 'step6-espeak-fixture'

async function seedStep6Fixture(db, deadline) {
  const { owner, referenceSha256, promptDigest } = fixture
  await db.query('INSERT INTO cloud_ai.accounts(account_id,balance) VALUES($1,1)', [owner])
  await db.query(`INSERT INTO cloud_ai.consents VALUES
    ($1,$2,$3,'voice-cloning','verified','pinned-espeak-synthetic-fixture',$4)`,
  [consentId, owner, referenceSha256, new Date(deadline)])
  await db.query('INSERT INTO cloud_ai.reference_consent_scopes VALUES($1,$2)', [consentId, promptDigest])
}

async function listenStep6Session({ tls, port, directory, deadline, clientDeadline = deadline, cleanup }) {
  const now = () => Date.now()
  const pending = createStep6Pending({ deadline, now })
  const token = randomBytes(32).toString('base64url')
  const pin = Buffer.from(digest(token), 'hex')
  const path = /^\/cloud-ai\/step6\/([a-f0-9-]{36})(\/audio)?$/
  let retiredAt, retiredMonotonic, stopped = false
  const principal = auth => typeof auth === 'string' && /^Bearer [A-Za-z0-9_-]{43}$/.test(auth) &&
    timingSafeEqual(Buffer.from(digest(auth.slice(7)), 'hex'), pin)
  const remaining = () => retiredAt === undefined ? pending.sessionRemaining() :
    Math.min(retiredAt + 600_000 - now(), retiredMonotonic + 600_000 - performance.now())
  const json = (statusCode, data) => ({ statusCode, body: JSON.stringify(data), headers: {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  } })
  const server = await listenPilotDesktop({ tls, port,
    extraPostLimit: url => path.test(url) && !url.endsWith('/audio') ? maxBody : 0,
    async handle(event) {
      if (stopped || !principal(event.headers.authorization) || remaining() <= 0) {
        return json(401, { error: 'unauthenticated' })
      }
      const { path: url, httpMethod: method } = event
      try {
        const match = path.exec(url)
        if (retiredAt === undefined) {
          if (url === '/cloud-ai/capacity' && (method === 'GET' || method === 'POST')) {
            return json(200, { phase: pending.phase() })
          }
          if (url === '/cloud-ai/balance' && method === 'GET') return json(200, await pending.balance())
        }
        if (!match || !keyPattern.test(match[1])) return json(404, { error: 'not_found' })
        const [, key, audio] = match
        if (retiredAt !== undefined && method !== 'GET') return json(403, { error: 'read_only' })
        if (method === 'GET') {
          const status = await pending.status(key)
          if (retiredAt !== undefined && ACTIVE.has(status.status)) return json(404, { error: 'job_not_found' })
          if (!audio) return remaining() > 0 ? json(200, status) : json(401, { error: 'unauthenticated' })
          const bytes = await pending.audio(key)
          if (remaining() <= 0) return json(401, { error: 'unauthenticated' })
          return { ...json(200, null), headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' },
            isBase64Encoded: true, body: bytes.toString('base64') }
        }
        if (!audio && method === 'DELETE') return json(200, await pending.cancel(key))
        if (!audio && method === 'POST') {
          let input
          try { input = JSON.parse(event.body) } catch { return json(400, { error: 'invalid_json' }) }
          return json(200, pending.submit(key, input))
        }
        return json(404, { error: 'not_found' })
      } catch (error) {
        return error instanceof CloudError ? json(error.status, { error: error.code }) :
          json(503, { error: 'cloud_unavailable' })
      }
    },
  })
  cleanup.push(() => {
    stopped = true
    pending.stop()
    server.closeAllConnections()
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  const sessionFile = join(directory, 'desktop-session.json')
  writeFileSync(sessionFile, JSON.stringify({ token, consentId, subject: fixture.owner, expiresAt: clientDeadline,
    origin: 'https://127.0.0.1:' + server.address().port }) + '\n', { mode: 0o600, flag: 'wx' })
  cleanup.push(() => unlinkSync(sessionFile))
  return { port: server.address().port, pending, remaining,
    retire(at) {
      retiredAt ??= at
      retiredMonotonic ??= performance.now() - Math.max(0, now() - at)
    },
  }
}

async function startStep6Desktop({ tls, port, job, syntheticPolicy, deadline, appConfig, brokerQuery, cleanup, session }) {
  session ??= await listenStep6Session({ tls, port, directory: job.directory, deadline, cleanup })
  const key = randomBytes(32)
  const filename = join(job.directory, 'cloud-ai-synthetic-pilot.sqlite')
  let storage
  try {
    storage = createPilotMedia({ filename,
      key, query: brokerQuery, syntheticPolicy, step6Provider: job.provider })
  } finally { key.fill(0) }
  cleanup.push(() => {
    storage.close()
    rmSync(filename, { force: true })
  })
  const repository = createPostgresRepository({ config: appConfig, pool: new Pool(appConfig), privateReferences: true,
    confirmReferenceErasure: storage.confirmReferenceErasure, step6Provider: job.provider })
  cleanup.push(() => repository.close())

  const token = randomBytes(32).toString('base64url')
  const authenticate = async candidate => candidate === token
    ? { subject: fixture.owner, cloudAllowed: true, expiresAt: Number.MAX_SAFE_INTEGER } : null
  const ttl = step5Windows.hardCeilingMs
  const service = createCloudService({ repository, authenticate, provider: job.provider, referenceStorage: storage,
    media: createBrokerOutputMedia(storage), now: () => Date.now(),
    policy: { jobTtlMs: ttl, executionTimeoutMs: ttl, referenceTtlMs: 300_000 } })
  session.pending.attach(service, token, consentId)
  job.attach(service, session.pending)
  cleanup.push(async () => {
    session.pending.stop()
    await session.pending.settle()
    await job.stop()
  })

  return session
}

module.exports = { seedStep6Fixture, startStep6Desktop, listenStep6Session }
