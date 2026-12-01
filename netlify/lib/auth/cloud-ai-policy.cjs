'use strict'

const maintenanceFields = [
  'jobsSettled',
  'referencesErased',
  'outputsErased',
  'textsErased',
  'jobsScrubbed',
  'deletionsCompleted',
  'submissionsPruned',
]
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

function safeLog(code, fields) {
  if (errorCodes.has(code)) console.error(code)
  if (code === 'cloud_ai_maintenance_completed') console.info(code, numericFields(fields, maintenanceFields))
  if (code === 'cloud_ai_request') console.info(code, numericFields(fields, ['status', 'durationMs']))
}

function contextAllowsCloudAi(env) {
  return env?.CONTEXT === 'production' ||
    (env?.CLOUD_AI_ENABLED === 'true' && env.CLOUD_AI_ALLOW_NONPROD === 'true')
}

module.exports = { contextAllowsCloudAi, maintenanceFields, numericFields, safeLog }
