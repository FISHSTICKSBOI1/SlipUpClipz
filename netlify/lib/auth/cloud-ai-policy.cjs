'use strict'

const maintenanceFields = [
  'jobsSettled',
  'referencesErased',
  'outputsErased',
  'textsErased',
  'jobsScrubbed',
  'deletionsCompleted',
  'submissionsPruned',
  'deletionsOverdue',
  'deletionAlertsRaised',
  'outboxAlertsRaised',
]
const consumerPattern = /^[a-z0-9_-]{1,32}$/
const eventIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const alertCodes = new Set(['deletion_overdue', 'outbox_consumer_stuck'])
const errorCodes = new Set([
  'cloud_ai_auth_config_invalid',
  'cloud_ai_config_invalid',
  'cloud_ai_runtime_unavailable',
  'cloud_ai_handler_unavailable',
  'cloud_ai_maintenance_failed',
])

function numericFields(fields, allowed) {
  const result = {}
  for (const name of allowed) {
    const value = fields?.[name]
    if (Number.isFinite(value)) result[name] = value
  }
  return result
}

function maintenanceCounts(summary) {
  const counts = numericFields(summary, maintenanceFields)
  const consumers = summary?.outboxStuckByConsumer
  if (consumers && typeof consumers === 'object' && !Array.isArray(consumers)) {
    counts.outboxStuckByConsumer = Object.fromEntries(Object.entries(consumers)
      .filter(([consumer, count]) => consumerPattern.test(consumer) && Number.isFinite(count)))
  }
  return counts
}

function logAlert(fields) {
  const { code, consumer, eventId } = fields ?? {}
  if (!alertCodes.has(code)) return
  const alert = { code, ...numericFields(fields, ['count']) }
  if (typeof consumer === 'string' && consumerPattern.test(consumer)) alert.consumer = consumer
  if (typeof eventId === 'string' && eventIdPattern.test(eventId)) alert.eventId = eventId
  console.info('cloud_ai_alert', alert)
}

function safeLog(code, fields) {
  if (errorCodes.has(code)) {
    const errors = code === 'cloud_ai_config_invalid' && Array.isArray(fields?.errors)
      ? fields.errors.filter(value => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value))
      : []
    if (errors.length) console.error(code, { errors })
    else console.error(code)
  }
  if (code === 'cloud_ai_maintenance_completed') console.info(code, maintenanceCounts(fields))
  if (code === 'cloud_ai_alert') logAlert(fields)
  if (code === 'cloud_ai_request') console.info(code, numericFields(fields, ['status', 'durationMs']))
}

function runtimeConfigIsValid(runtime, env) {
  const result = runtime.validateCloudAiConfig(env)
  if (result?.ok === true) return true
  safeLog('cloud_ai_config_invalid', { errors: result?.errors })
  return false
}

function contextAllowsCloudAi(env) {
  return env?.CONTEXT === 'production' ||
    (env?.CLOUD_AI_ENABLED === 'true' && env.CLOUD_AI_ALLOW_NONPROD === 'true')
}

module.exports = { contextAllowsCloudAi, maintenanceCounts, runtimeConfigIsValid, safeLog }
