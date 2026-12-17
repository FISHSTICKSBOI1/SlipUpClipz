'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { Pool } = require('./pg-driver.cjs')
const { createCloudAiRuntimeFromEnv, validateCloudAiConfig, runCloudAiMaintenance, CloudAiConfigError } = require('../../netlify/lib/cloud-ai/runtime.cjs')
const { deliveryOperations } = require('../../netlify/lib/cloud-ai/pg/events.cjs')
const { reportDeletionOverdue } = require('../../netlify/lib/cloud-ai/telemetry.cjs')

const config = {
  CLOUD_AI_DATABASE_URL: 'postgresql://cloud_ai_app:private-db-example@127.0.0.1:5432/slipupclipz_cloud_ai',
  CLOUD_AI_DB_TLS: 'loopback-only',
  CLOUD_AI_MEDIA_KEY: Buffer.alloc(32, 17).toString('base64'),
}
const identity = { accountId: randomUUID(), scopes: ['cloud-ai:generate'] }
const job = { httpMethod: 'POST', path: '/cloud-ai/jobs', body: JSON.stringify({
  idempotencyKey: randomUUID(), referenceId: randomUUID(), consentId: randomUUID(), text: 'test', refText: 'test',
}) }

test('config preflight parses only and returns fixed codes without logging or connecting', t => {
  const connect = t.mock.method(Pool.prototype, 'connect', () => assert.fail('opened a database connection'))
  const log = t.mock.method(console, 'info', () => assert.fail('logged configuration'))
  const remote = { ...config, CLOUD_AI_DATABASE_URL: config.CLOUD_AI_DATABASE_URL.replace('127.0.0.1', 'db.example.test'),
    CLOUD_AI_DB_TLS: 'verify-full', CLOUD_AI_DB_CA_FILE: require('node:path').resolve(__dirname, 'no-test-ca.pem') }
  assert.deepEqual(validateCloudAiConfig(config), { ok: true })
  assert.deepEqual(validateCloudAiConfig(remote), { ok: true })
  assert.deepEqual(validateCloudAiConfig({}), { ok: false, errors: ['database_url_required', 'media_key_required'] })
  const invalid = (overrides, ...errors) =>
    assert.deepEqual(validateCloudAiConfig({ ...config, ...overrides }), { ok: false, errors })
  for (const url of ['https://db.example.test', 'postgresql://db.example.test',
    config.CLOUD_AI_DATABASE_URL + '?sslmode=disable', config.CLOUD_AI_DATABASE_URL.replace('cloud_ai_app', 'cloud_ai_migrator'),
    config.CLOUD_AI_DATABASE_URL.replace(':5432', ':65536'), config.CLOUD_AI_DATABASE_URL.replace('127.0.0.1', 'bad..host')]) {
    invalid({ CLOUD_AI_DATABASE_URL: url }, 'database_url_invalid')
  }
  invalid({ CLOUD_AI_DATABASE_URL: remote.CLOUD_AI_DATABASE_URL }, 'database_tls_invalid')
  invalid({ CLOUD_AI_DB_TLS: 'require' }, 'database_tls_invalid')
  invalid({ CLOUD_AI_DB_TLS: 'verify-full', CLOUD_AI_DB_CA_FILE: 'relative-ca.pem' }, 'database_tls_invalid')
  const noncanonical = Buffer.alloc(32).toString('base64').slice(0, -2) + 'B='
  for (const key of [noncanonical, Buffer.alloc(31).toString('base64'), config.CLOUD_AI_MEDIA_KEY.trimEnd() + '\n']) {
    invalid({ CLOUD_AI_MEDIA_KEY: key }, 'media_key_invalid')
  }
  for (const [key, value] of Object.entries({ POOL_MAX: '33', POOL_IDLE_MS: '999', POOL_LIFETIME_SECONDS: '0',
    CONNECT_MS: '1e3', STATEMENT_MS: '1000', LOCK_MS: '10001', IDLE_TRANSACTION_MS: 1000 })) {
    invalid({ [`CLOUD_AI_DB_${key}`]: value }, 'database_limits_invalid')
  }
  invalid({ CLOUD_AI_MEDIA_KEY: 'private-key-placeholder', CLOUD_AI_JOBS_PER_MINUTE: '01',
    CLOUD_AI_OUTBOX_RETRY_BASE_MS: '300001', CLOUD_AI_MAINTENANCE_BATCH_SIZE: '101' },
  'media_key_invalid', 'capacity_limits_invalid', 'outbox_retry_invalid', 'maintenance_limits_invalid')
  assert.equal(connect.mock.callCount(), 0)
  assert.equal(log.mock.callCount(), 0)
})

test('runtime is lazy and checks replay and revocation before rejecting an unavailable job', async t => {
  const queries = []
  const connections = t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql) { queries.push(sql); return { rows: [] } },
    release() {},
  }))
  const reads = []
  const env = new Proxy(config, { get(values, key) {
    reads.push(key)
    return values[key]
  } })
  const runtime = createCloudAiRuntimeFromEnv(env)
  t.after(() => runtime.close())
  assert.deepEqual(reads, [])
  assert.equal(connections.mock.callCount(), 0)
  for (const event of [{ httpMethod: 'GET', path: '/cloud-ai/capacity' }, { httpMethod: 'POST', path: '/cloud-ai/capacity' }]) {
    const response = await runtime.handleCloudAi(event, identity)
    assert.equal(response.statusCode, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'capacity_unavailable' })
  }
  assert.equal(connections.mock.callCount(), 0)
  const response = await runtime.handleCloudAi(job, identity)
  assert.equal(response.statusCode,503)
  assert.deepEqual(JSON.parse(response.body),{error:'capacity_unavailable'})
  assert.equal(connections.mock.callCount(),2)
  assert.equal(queries.length,8)
  assert.match(queries[2],/^SELECT \* FROM cloud_ai.jobs WHERE account_id=/)
  assert.match(queries[6],/^SELECT 1 FROM cloud_ai.consents/)
  assert.equal(reads.filter(key => key === 'CLOUD_AI_MEDIA_KEY').length, 1)
  assert.equal(reads.includes('CLOUD_AI_ENABLED'), false)
  assert.equal(runtime.close(), runtime.close())
})

test('incomplete and invalid runtime env yields a fixed redacted config error on first call', async () => {
  for (const env of [{}, { ...config, CLOUD_AI_MEDIA_KEY: 'private-media-placeholder' },
    { ...config, CLOUD_AI_DATABASE_URL: config.CLOUD_AI_DATABASE_URL + '?sslmode=disable' },
    { ...config, CLOUD_AI_MEDIA_KEY: undefined }]) {
    const runtime = createCloudAiRuntimeFromEnv(env)
    const check = error => {
      assert.ok(error instanceof CloudAiConfigError)
      assert.equal(error.code, 'cloud_ai_config_invalid')
      assert.equal(error.message, 'Cloud AI configuration is invalid or unavailable.')
      assert.equal(error.cause, undefined)
      return true
    }
    await assert.rejects(runtime.handleCloudAi(job, identity), check)
    await assert.rejects(runtime.resolveAccount('auth0|test'), check)
    await runtime.close()
  }
  const neverUsed = createCloudAiRuntimeFromEnv(new Proxy({}, { get() { assert.fail('close parsed configuration') } }))
  await neverUsed.close()
})

test('runtime graph excludes test and pilot modules and uses package imports', () => {
  const runtimePath = require.resolve('../../netlify/lib/cloud-ai/runtime.cjs')
  execFileSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict')
    const {readFileSync}=require('node:fs')
    const {createCloudAiRuntimeFromEnv}=require(${JSON.stringify(runtimePath)})
    const runtime=createCloudAiRuntimeFromEnv(${JSON.stringify(config)})
    runtime.handleCloudAi({httpMethod:'GET',path:'/cloud-ai/capacity'},${JSON.stringify(identity)}).then(async response=>{
      assert.equal(response.statusCode,503)
      const loadedModules=Object.keys(require.cache)
      assert.equal(loadedModules.some(file=>/cloud-ai-dev-server|[\\\\/]memory-port[.]cjs$/.test(file)),false)
      const cloudModules=loadedModules.filter(file=>/[\\\\/]cloud-ai[\\\\/]/.test(file))
      for(const file of loadedModules.filter(file=>!/[\\\\/]node_modules[\\\\/]/.test(file))){
        assert.doesNotMatch(readFileSync(file,'utf8'), /require\\s*[(]\\s*['"][^'"]*node_modules[\\\\/]/, file)
      }
      assert.equal(cloudModules.some(file=>/salad-|pilot|step[56]-|private-audio-local/.test(file)),false)
      await runtime.close()
    }).catch(error=>{console.error(error);process.exitCode=1})
  `], { windowsHide: true })
})

test('outbox rejects unregistered consumers and malformed options before opening a transaction', async () => {
  const outbox = deliveryOperations(() => assert.fail('opened a transaction for an invalid call'))
  const eventId = randomUUID()
  for (const consumer of [undefined, '04', '05', 'ENTITLEMENTS', 'unknown']) {
    await assert.rejects(outbox.readOutbox({ consumer }), { code: 'unregistered_outbox_consumer' })
    await assert.rejects(outbox.ackOutbox({ consumer, eventId }), { code: 'unregistered_outbox_consumer' })
  }
  const consumer = 'entitlements'
  for (const limit of [0, -1, 101, '1', 1.5])
    await assert.rejects(outbox.readOutbox({ consumer, limit }), { code: 'invalid_outbox_limit' })
  await assert.rejects(outbox.readOutbox({ consumer, cursor: 'unknown' }), { code: 'invalid_outbox_cursor' })
  await assert.rejects(outbox.ackOutbox({ consumer, eventId: 'unknown' }), { code: 'outbox_event_not_found' })
})

test('deletion overdue telemetry contains only its fixed code and a positive integer count', () => {
  const events = []
  for (const count of [0, -1, 'private', 2]) reportDeletionOverdue(event => events.push(event), count)
  assert.deepEqual(events, [{ code: 'deletion_overdue', count: 2 }])
})

test('request and maintenance telemetry emits only the fixed redacted fields', async t => {
  const records = [], telemetry = event => records.push(event)
  const token = 'private-user-access-token'
  const speech = 'private-prompt-and-reference-text'
  const audio = require('./fixtures.cjs').wav().toString('base64')
  const jobId = randomUUID()
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql) {
      if (sql.includes('SELECT * FROM cloud_ai.jobs WHERE job_id=')) return { rows: [{
        job_id: jobId, account_id: identity.accountId, cost: 1, status: 'queued',
        created_at: new Date(), prompt: speech,
      }] }
      if (sql.includes('cloud_ai.reference_uploads')) throw new Error([token, speech, audio].join(' '))
      return { rows: [], rowCount: 0 }
    },
    release() {},
  }))
  const runtime = createCloudAiRuntimeFromEnv(config, { telemetry })
  t.after(() => runtime.close())
  const headers = { authorization: `Bearer ${token}` }
  await runtime.handleCloudAi({ ...job, headers, body: JSON.stringify({ ...JSON.parse(job.body), text: speech, refText: speech }) }, identity)
  await runtime.handleCloudAi({ httpMethod: 'POST', path: `/cloud-ai/references/${token}`, headers,
    body: audio, isBase64Encoded: true }, identity)
  await runtime.handleCloudAi({ httpMethod: 'GET', path: `/cloud-ai/jobs/${jobId}`, headers,
    queryStringParameters: { token } }, identity)
  await runtime.handleCloudAi({ httpMethod: 'GET', path: `/${token}`, headers }, { accountId: token })
  await runCloudAiMaintenance(config, { signal: AbortSignal.abort(), telemetry })
  await assert.rejects(runCloudAiMaintenance({ ...config, CLOUD_AI_MEDIA_KEY: token }, { telemetry }), CloudAiConfigError)
  assert.deepEqual(records.map(({ route, status, errorCode, jobId }) => ({ route, status, errorCode, jobId })), [
    { route: 'job.create', status: 503, errorCode: 'capacity_unavailable', jobId: null },
    { route: 'reference.stage', status: 503, errorCode: 'cloud_unavailable', jobId: null },
    { route: 'job.read', status: 200, errorCode: null, jobId },
    { route: 'unknown', status: 401, errorCode: 'unauthenticated', jobId: null },
    { route: 'maintenance', status: 200, errorCode: null, jobId: null },
    { route: 'maintenance', status: 503, errorCode: 'cloud_unavailable', jobId: null },
  ])
  for (const record of records) {
    assert.deepEqual(Object.keys(record), ['route', 'status', 'errorCode', 'durationMs', 'accountIdHash', 'jobId'])
    assert.ok(Number.isInteger(record.durationMs) && record.durationMs >= 0)
  }
  assert.match(records[0].accountIdHash, /^[0-9a-f]{64}$/)
  assert.equal(records[0].accountIdHash, records[2].accountIdHash)
  assert.equal(records[3].accountIdHash, null)
  const serialized = JSON.stringify(records)
  for (const secret of [identity.accountId, token, speech, audio, 'private-db-example',
    config.CLOUD_AI_DATABASE_URL, config.CLOUD_AI_MEDIA_KEY]) assert.equal(serialized.includes(secret), false)
})
