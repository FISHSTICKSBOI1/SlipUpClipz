'use strict'

const { createHmac } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { loadProductionDatabaseConfig, runtimeDatabaseConfigError } = require('./database-config.cjs')
const { createPostgresRepository } = require('./pg/repository.cjs')
const { createCloudService, CloudError } = require('./service.cjs')
const { createVerifiedCloudHandler } = require('./http.cjs')
const { createBrokerOutputMedia } = require('./private-audio.cjs')
const { createUnavailableProvider } = require('./provider/capabilities.cjs')
const { routeFor, defaultSink, report, reportDeletionOverdue, reportOutboxStuck } = require('./telemetry.cjs')
const { DEFAULT_LIMITS } = require('./pg/rate-limits.cjs')
const { DEFAULT_RETRY } = require('./pg/events.cjs')

class CloudAiConfigError extends Error {
  constructor() {
    super('Cloud AI configuration is invalid or unavailable.')
    this.name = 'CloudAiConfigError'
    this.code = 'cloud_ai_config_invalid'
  }
}

function integer(env, name, fallback, max) {
  const value = env[name]
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || Number(value) > max)
    throw new CloudAiConfigError()
  return Number(value)
}

function mediaKey(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new CloudAiConfigError()
  const key = Buffer.from(encoded, 'base64')
  if (key.length === 32 && key.toString('base64') === encoded) return key
  key.fill(0)
  throw new CloudAiConfigError()
}

function capacityLimits(env) {
  return {
    maxJobsPerMinute: integer(env, 'CLOUD_AI_JOBS_PER_MINUTE', DEFAULT_LIMITS.maxJobsPerMinute, 10000),
    maxActivePerAccount: integer(env, 'CLOUD_AI_ACTIVE_JOBS_PER_ACCOUNT', DEFAULT_LIMITS.maxActivePerAccount, 1000),
    maxReferencesPerMinute: integer(env, 'CLOUD_AI_REFERENCE_GRANTS_PER_MINUTE', DEFAULT_LIMITS.maxReferencesPerMinute, 10000),
  }
}

function outboxRetrySettings(env) {
  const base = integer(env, 'CLOUD_AI_OUTBOX_RETRY_BASE_MS', DEFAULT_RETRY.base, 2147483647)
  const max = integer(env, 'CLOUD_AI_OUTBOX_RETRY_MAX_MS', DEFAULT_RETRY.max, 2147483647)
  const stuckAfterAttempts = integer(env, 'CLOUD_AI_OUTBOX_STUCK_AFTER_ATTEMPTS', DEFAULT_RETRY.stuckAfterAttempts, 2147483647)
  if (base > max) throw new CloudAiConfigError()
  return { base, max, stuckAfterAttempts }
}

function maintenanceSettings(env) {
  return {
    limit: integer(env, 'CLOUD_AI_MAINTENANCE_BATCH_SIZE', 20, 100),
    metadataRetentionMs: integer(env, 'CLOUD_AI_JOB_METADATA_RETENTION_DAYS', 90, 3650) * 86_400_000,
  }
}

function validateCloudAiConfig(env = process.env) {
  const errors = []
  const database = runtimeDatabaseConfigError(env)
  if (database) errors.push(database)
  const encoded = env.CLOUD_AI_MEDIA_KEY
  if (encoded === undefined || encoded === '') errors.push('media_key_required')
  else {
    try { mediaKey(encoded).fill(0) } catch { errors.push('media_key_invalid') }
  }
  for (const [parse, code] of [[capacityLimits, 'capacity_limits_invalid'],
    [outboxRetrySettings, 'outbox_retry_invalid'], [maintenanceSettings, 'maintenance_limits_invalid']]) {
    try { parse(env) } catch { errors.push(code) }
  }
  return errors.length ? { ok: false, errors } : { ok: true }
}

function createCloudAiRuntimeFromEnv(env = process.env, { telemetry = defaultSink, provider, creditIntake } = {}) {
  let runtime, closed = false, closing, telemetryKey
  function initialize() {
    if (closed) throw new CloudError('cloud_unavailable', 503)
    if (runtime) return runtime
    let config, key, limits, outboxRetry
    try {
      config = loadProductionDatabaseConfig('runtime', { env })
      limits = capacityLimits(env)
      outboxRetry = outboxRetrySettings(env)
      key = mediaKey(env.CLOUD_AI_MEDIA_KEY)
    } catch {
      throw new CloudAiConfigError()
    }
    let repository
    try {
      repository = createPostgresRepository({ config, mediaKey: key, privateReferences: true, limits, creditIntake, outboxRetry })
      telemetryKey = createHmac('sha256', key).update('cloud-ai-telemetry-v1').digest()
    } finally { key.fill(0) }
    const service = createCloudService({
      repository,
      referenceStorage: repository.privateAudio,
      media: createBrokerOutputMedia(repository.privateAudio),
      provider: provider ?? createUnavailableProvider(() => { throw new CloudError('capacity_unavailable', 503) }),
    })
    runtime = { repository, service, handle: createVerifiedCloudHandler({ service, enabled: true }) }
    return runtime
  }

  let nextSweepAt = 0, sweeping
  async function handleRequest(event, identity) {
    const { handle, service } = initialize()
    const response = await handle(event, identity)
    if (response.statusCode >= 200 && response.statusCode < 300) {
      const release = event.httpMethod === 'DELETE' &&
        (event.path === '/cloud-ai/account/data' || event.path.startsWith('/cloud-ai/references/') ||
          event.path.startsWith('/cloud-ai/consents/'))
      if (release || Date.now() >= nextSweepAt) {
        if (!sweeping) {
          nextSweepAt = Date.now() + 60000
          // The durable sweep is also safe to retry if this invocation ends early.
          sweeping = service.sweep().catch(() => {}).finally(() => { sweeping = undefined })
        }
        await sweeping
      }
    }
    return response
  }
  return Object.freeze({
    async handleCloudAi(event, identity) {
      const started = performance.now()
      const route = routeFor(event)
      let status = 503, errorCode = 'cloud_unavailable', jobId
      try {
        const response = await handleRequest(event, identity)
        status = response.statusCode
        errorCode = status >= 400 ? JSON.parse(response.body).error : null
        if (status === 200 && route.startsWith('job.'))
          jobId = route === 'job.audio' ? event.path.split('/')[3] : JSON.parse(response.body).id
        return response
      } finally {
        report(telemetry, { route, status, errorCode, started, key: telemetryKey, accountId: identity?.accountId, jobId })
      }
    },
    async resolveAccount(subject) { return initialize().repository.resolveAccount(subject) },
    async maintain(options) { return initialize().repository.maintain(options) },
    async readOutbox(options) { return initialize().repository.readOutbox(options) },
    async ackOutbox(options) { return initialize().repository.ackOutbox(options) },
    async withOutboxReceipt(options, callback) { return initialize().repository.withOutboxReceipt(options, callback) },
    async recordConsumerFailure(options) { return initialize().repository.recordConsumerFailure(options) },
    async consumerEventState(options) { return initialize().repository.consumerEventState(options) },
    async resetStuckEvent(options) { return initialize().repository.resetStuckEvent(options) },
    async grantCredits(options) {
      const { repository } = initialize()
      if (!repository.grantCredits) throw new CloudError('cloud_unavailable', 503)
      return repository.grantCredits(options)
    },
    async reverseGrant(options) {
      const { repository } = initialize()
      if (!repository.reverseGrant) throw new CloudError('cloud_unavailable', 503)
      return repository.reverseGrant(options)
    },
    async applyCumulativeRefund(options) {
      const { repository } = initialize()
      if (!repository.applyCumulativeRefund) throw new CloudError('cloud_unavailable', 503)
      return repository.applyCumulativeRefund(options)
    },
    close() {
      closed = true
      return closing ??= (async () => {
        await sweeping
        try { await runtime?.repository.close() } finally { telemetryKey?.fill(0) }
      })()
    },
  })
}

async function runCloudAiMaintenance(env = process.env, { now = Date.now, signal, telemetry = defaultSink } = {}) {
  const started = performance.now()
  const runtime = createCloudAiRuntimeFromEnv(env)
  let status = 503, errorCode = 'cloud_unavailable'
  try {
    const { outboxAlerts, ...summary } = await runtime.maintain({
      at: typeof now === 'function' ? now() : now,
      signal,
      ...maintenanceSettings(env),
    })
    reportDeletionOverdue(telemetry, summary.deletionAlertsRaised)
    for (const { consumer, eventId } of outboxAlerts) reportOutboxStuck(telemetry, consumer, eventId)
    status = 200
    errorCode = null
    return { ...summary, outboxAlertsRaised: outboxAlerts.length }
  } finally {
    try { await runtime.close() } finally { report(telemetry, { route: 'maintenance', status, errorCode, started }) }
  }
}

module.exports = { createCloudAiRuntimeFromEnv, validateCloudAiConfig, runCloudAiMaintenance, CloudAiConfigError }
