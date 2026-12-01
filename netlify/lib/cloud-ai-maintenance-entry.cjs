'use strict'

const summaryFields = [
  'jobsSettled',
  'referencesErased',
  'outputsErased',
  'textsErased',
  'jobsScrubbed',
  'deletionsCompleted',
  'submissionsPruned',
]

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  }
}

function createMaintenanceEntry({ env, loadRuntime, now = Date.now, timeoutMs = 25_000 }) {
  return async function handler(event) {
    const headers = event?.headers
    const scheduled = String(headers?.['x-nf-event'] || headers?.['X-NF-Event'] || '').toLowerCase()
    const agent = String(headers?.['user-agent'] || headers?.['User-Agent'] || '')
    if (scheduled !== 'schedule' && !agent.includes('Netlify Clockwork')) {
      return jsonResponse(404, { error: 'not_found' })
    }
    if (env.CLOUD_AI_ENABLED !== 'true') return jsonResponse(200, { skipped: 'disabled' })

    let runtime
    try {
      runtime = loadRuntime()
      if (typeof runtime?.runCloudAiMaintenance !== 'function') throw new TypeError()
    } catch {
      console.error('cloud_ai_runtime_unavailable')
      return jsonResponse(503, { error: 'cloud_unavailable' })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const summary = await runtime.runCloudAiMaintenance(env, {
        now,
        signal: controller.signal,
        telemetry: () => {},
      })
      const counts = {}
      for (const field of summaryFields) {
        const value = summary[field]
        if (Number.isFinite(value)) counts[field] = value
      }
      console.info(counts)
      return jsonResponse(200, counts)
    } catch (error) {
      if (error?.code === 'cloud_ai_config_invalid') {
        console.error('cloud_ai_config_invalid')
        return jsonResponse(503, { error: 'cloud_unavailable' })
      }
      console.error('cloud_ai_maintenance_failed')
      return jsonResponse(500, { error: 'internal_error' })
    } finally {
      clearTimeout(timer)
    }
  }
}

module.exports = { createMaintenanceEntry }
