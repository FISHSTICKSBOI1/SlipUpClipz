'use strict'

const { randomBytes, timingSafeEqual } = require('node:crypto')
const { writeFileSync, unlinkSync } = require('node:fs')
const { join } = require('node:path')
const { Pool } = require('./node_modules/pg')
const { createCloudService } = require('./service.cjs')
const { createCloudHandler } = require('./http.cjs')
const { listenPilotDesktop } = require('./pilot-loopback.cjs')
const { createPilotMedia } = require('./pilot-media.cjs')
const { createBrokerOutputMedia } = require('./private-audio-local.cjs')
const { createPostgresRepository } = require('./pg/repository.cjs')
const { fixture } = require('./provider/step5-job.cjs')
const { digest } = require('./provider/profile.cjs')
const { step5Windows } = require('./provider/log-attestation.cjs')

const consentId = 'step6-espeak-fixture'

async function seedStep6Fixture(db, deadline) {
  const { owner, referenceSha256, promptDigest } = fixture
  await db.query('INSERT INTO cloud_ai.accounts(account_id,balance) VALUES($1,1)', [owner])
  await db.query(`INSERT INTO cloud_ai.consents VALUES
    ($1,$2,$3,'voice-cloning','verified','pinned-espeak-synthetic-fixture',$4)`,
  [consentId, owner, referenceSha256, new Date(deadline)])
  await db.query('INSERT INTO cloud_ai.reference_consent_scopes VALUES($1,$2)', [consentId, promptDigest])
}

async function startStep6Desktop({ tls, port, job, syntheticPolicy, deadline, appConfig, brokerQuery, cleanup }) {
  const key = randomBytes(32)
  let storage
  try {
    storage = createPilotMedia({ filename: join(job.directory, 'cloud-ai-synthetic-pilot.sqlite'),
      key, query: brokerQuery, syntheticPolicy, step6Provider: job.provider })
  } finally { key.fill(0) }
  cleanup.push(() => storage.close())
  const repository = createPostgresRepository({ config: appConfig, pool: new Pool(appConfig), privateReferences: true,
    confirmReferenceErasure: storage.confirmReferenceErasure, step6Provider: job.provider })
  cleanup.push(() => repository.close())

  const token = randomBytes(32).toString('base64url')
  const pin = Buffer.from(digest(token), 'hex')
  const authenticate = async candidate => {
    if (Date.now() >= deadline || typeof candidate !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(candidate) ||
        !timingSafeEqual(Buffer.from(digest(candidate), 'hex'), pin)) return null
    return { subject: fixture.owner, cloudAllowed: true, expiresAt: deadline }
  }
  const ttl = step5Windows.hardCeilingMs
  const service = createCloudService({ repository, authenticate, provider: job.provider, referenceStorage: storage,
    media: createBrokerOutputMedia(storage), policy: { jobTtlMs: ttl, executionTimeoutMs: ttl, referenceTtlMs: ttl } })
  job.attach(service)
  cleanup.push(job.stop)

  const server = await listenPilotDesktop({ tls, port, handle: createCloudHandler({ service, enabled: true }) })
  cleanup.push(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const sessionFile = join(job.directory, 'desktop-session.json')
  writeFileSync(sessionFile, JSON.stringify({ token, consentId, subject: fixture.owner, expiresAt: deadline,
    origin: 'https://127.0.0.1:' + server.address().port }) + '\n', { mode: 0o600, flag: 'wx' })
  cleanup.push(() => unlinkSync(sessionFile))
  return server.address().port
}

module.exports = { seedStep6Fixture, startStep6Desktop }
