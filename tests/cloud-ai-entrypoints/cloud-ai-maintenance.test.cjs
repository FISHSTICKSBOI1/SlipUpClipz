'use strict'

const assert = require('node:assert/strict')
const Module = require('node:module')
const { test } = require('node:test')
const { createMaintenanceEntry } = require('../../netlify/lib/cloud-ai-maintenance-entry.cjs')

const env = { CONTEXT: 'production', CLOUD_AI_ENABLED: 'true', PRIVATE_VALUE: 'private env value' }
const event = { headers: { 'x-nf-event': 'schedule' }, body: 'private request body' }
const validateCloudAiConfig = () => ({ ok: true })

test('the v1 function declares the schedule and skips a disabled run without requiring the runtime', async t => {
  const functionPath = require.resolve('../../netlify/functions/cloud-ai-maintenance.cjs')
  const previous = process.env.CLOUD_AI_ENABLED
  const previousContext = process.env.CONTEXT
  process.env.CLOUD_AI_ENABLED = 'TRUE'
  process.env.CONTEXT = 'production'
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUD_AI_ENABLED
    else process.env.CLOUD_AI_ENABLED = previous
    if (previousContext === undefined) delete process.env.CONTEXT
    else process.env.CONTEXT = previousContext
    delete require.cache[functionPath]
  })
  const requireModule = Module.prototype.require
  const loadRuntime = t.mock.fn(() => { throw new Error('private module resolution details') })
  t.mock.method(Module.prototype, 'require', function (id) {
    if (this.filename === functionPath && id === '../lib/cloud-ai/runtime.cjs') return loadRuntime()
    return requireModule.call(this, id)
  })
  const fn = require(functionPath)
  assert.deepEqual(fn.config, { schedule: '*/5 * * * *' })
  const response = await fn.handler(event)
  assert.equal(response.statusCode, 200)
  assert.deepEqual(JSON.parse(response.body), { skipped: 'disabled' })
  assert.equal(loadRuntime.mock.callCount(), 0)

  process.env.CLOUD_AI_ENABLED = 'true'
  const error = t.mock.method(console, 'error', () => {})
  assert.equal((await fn.handler(event)).statusCode, 503)
  assert.equal(loadRuntime.mock.callCount(), 1)
  assert.deepEqual(error.mock.calls.map(call => call.arguments), [['cloud_ai_runtime_unavailable']])
})

test('non-scheduled invocations return 404 regardless of the flag', async t => {
  const loadRuntime = t.mock.fn()
  for (const CLOUD_AI_ENABLED of ['true', 'false']) {
    const entry = createMaintenanceEntry({ env: { CLOUD_AI_ENABLED }, loadRuntime })
    const response = await entry({ headers: { 'x-nf-event': 'request', 'user-agent': 'browser' } })
    assert.equal(response.statusCode, 404)
  }
  assert.equal(loadRuntime.mock.callCount(), 0)
})

test('both scheduler headers invoke maintenance with the clock and signal and report sanitized counts', async t => {
  const info = t.mock.method(console, 'info', () => {})
  const now = () => 1_700_000_000_000
  const counts = {
    jobsSettled: 0, outputsErased: 2, deletionsOverdue: 5, deletionAlertsRaised: 1,
    outboxAlertsRaised: 2, outboxStuckByConsumer: { entitlements: 2, 'internal_queue-2': 0 },
  }
  const runCloudAiMaintenance = t.mock.fn(async (_, { telemetry }) => {
    telemetry({ privateValue: env.PRIVATE_VALUE })
    return {
      ...counts, aborted: false, accountId: 42, referencesErased: event.body,
      outboxStuckByConsumer: {
        ...counts.outboxStuckByConsumer, 'private@example.com': 1, invalid_count: '2', infinite: Infinity,
      },
    }
  })
  const entry = createMaintenanceEntry({ env, now, loadRuntime: () => ({ validateCloudAiConfig, runCloudAiMaintenance }) })

  for (const headers of [event.headers, { 'X-NF-Event': 'Schedule' }, { 'User-Agent': 'Netlify Clockwork' }]) {
    const response = await entry({ ...event, headers })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(JSON.parse(response.body), counts)
  }
  assert.equal(runCloudAiMaintenance.mock.callCount(), 3)
  for (const { arguments: [receivedEnv, options] } of runCloudAiMaintenance.mock.calls) {
    assert.equal(receivedEnv, env)
    assert.equal(options.now, now)
    assert.ok(options.signal instanceof AbortSignal)
    assert.equal(options.signal.aborted, false)
  }
  assert.deepEqual(info.mock.calls.map(call => call.arguments),
    Array(3).fill(['cloud_ai_maintenance_completed', counts]))
})

test('maintenance rejects invalid runtime config before running', async t => {
  const error = t.mock.method(console, 'error', () => {})
  const runCloudAiMaintenance = t.mock.fn()
  const validateCloudAiConfig = t.mock.fn(() => ({
    ok: false, errors: ['maintenance_limits_invalid', env.PRIVATE_VALUE],
  }))
  const entry = createMaintenanceEntry({
    env, loadRuntime: () => ({ validateCloudAiConfig, runCloudAiMaintenance }),
  })
  const response = await entry(event)
  assert.equal(response.statusCode, 503)
  assert.deepEqual(JSON.parse(response.body), { error: 'cloud_unavailable' })
  assert.deepEqual(validateCloudAiConfig.mock.calls.map(call => call.arguments), [[env]])
  assert.equal(runCloudAiMaintenance.mock.callCount(), 0)
  assert.deepEqual(error.mock.calls.map(call => call.arguments), [
    ['cloud_ai_config_invalid', { errors: ['maintenance_limits_invalid'] }],
  ])
})

test('maintenance logs only allowlisted alert codes and sanitized fields', async t => {
  const info = t.mock.method(console, 'info', () => {})
  const eventId = 'c9809f6f-447e-4a7c-a8a0-a74d994cf877'
  const email = 'private@example.com'
  const accountId = '59d726af-e98c-4757-ab0e-434722026509'
  const token = 'eyJhbGciOiJSUzI1NiJ9.payload.signature'
  const entry = createMaintenanceEntry({ env, loadRuntime: () => ({
    validateCloudAiConfig,
    async runCloudAiMaintenance(_, { telemetry }) {
      telemetry({ code: 'deletion_overdue', count: 3 })
      telemetry({ code: 'outbox_consumer_stuck', consumer: 'entitlements', eventId, email, accountId, token })
      telemetry({ code: 'outbox_consumer_stuck', consumer: email, eventId: token, count: '42' })
      telemetry({ code: 'unknown_alert', count: 7, consumer: 'entitlements', eventId })
      telemetry({ route: 'maintenance', status: 200, durationMs: 10 })
      return {}
    },
  }) })

  assert.equal((await entry(event)).statusCode, 200)
  assert.deepEqual(info.mock.calls.map(call => call.arguments), [
    ['cloud_ai_alert', { code: 'deletion_overdue', count: 3 }],
    ['cloud_ai_alert', { code: 'outbox_consumer_stuck', consumer: 'entitlements', eventId }],
    ['cloud_ai_alert', { code: 'outbox_consumer_stuck' }],
    ['cloud_ai_maintenance_completed', {}],
  ])
})

test('maintenance requires both exact flags outside production', async t => {
  t.mock.method(console, 'info', () => {})
  const loadRuntime = t.mock.fn(() => ({ validateCloudAiConfig, runCloudAiMaintenance: async () => ({}) }))
  for (const CONTEXT of ['deploy-preview', 'branch-deploy', 'dev', undefined, 'unknown']) {
    for (const flags of [
      { CLOUD_AI_ENABLED: 'true' },
      { CLOUD_AI_ENABLED: 'TRUE', CLOUD_AI_ALLOW_NONPROD: 'true' },
      { CLOUD_AI_ENABLED: 'true', CLOUD_AI_ALLOW_NONPROD: 'TRUE' },
    ]) {
      const entry = createMaintenanceEntry({ env: { CONTEXT, ...flags }, loadRuntime })
      const response = await entry(event)
      assert.equal(response.statusCode, 503)
      assert.deepEqual(JSON.parse(response.body), { error: 'cloud_unavailable' })
    }
  }
  assert.equal(loadRuntime.mock.callCount(), 0)
  const entry = createMaintenanceEntry({
    env: { ...env, CONTEXT: 'dev', CLOUD_AI_ALLOW_NONPROD: 'true' }, loadRuntime,
  })
  assert.equal((await entry({ headers: {} })).statusCode, 404)
  assert.equal(loadRuntime.mock.callCount(), 0)
  assert.equal((await entry(event)).statusCode, 200)
  assert.equal(loadRuntime.mock.callCount(), 1)
})

test('the signal aborts at the injected timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(console, 'info', () => {})
  let signal
  const entry = createMaintenanceEntry({ env, timeoutMs: 10, loadRuntime: () => ({
    validateCloudAiConfig,
    runCloudAiMaintenance(_, options) {
      signal = options.signal
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true }))
    },
  }) })

  const pending = entry(event)
  t.mock.timers.tick(9)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal((await pending).statusCode, 200)
})

test('configuration and unexpected errors return sanitized responses and log fixed codes', async t => {
  const info = t.mock.method(console, 'info', () => {})
  const error = t.mock.method(console, 'error', () => {})
  for (const [code, statusCode, body] of [
    ['cloud_ai_config_invalid', 503, { error: 'cloud_unavailable' }],
    ['private database code', 500, { error: 'internal_error' }],
  ]) {
    const entry = createMaintenanceEntry({ env, loadRuntime: () => ({
      validateCloudAiConfig,
      async runCloudAiMaintenance() {
        throw Object.assign(new Error(`${env.PRIVATE_VALUE} ${event.body}`), { code })
      },
    }) })
    const response = await entry(event)
    assert.equal(response.statusCode, statusCode)
    assert.deepEqual(JSON.parse(response.body), body)
  }
  assert.equal(info.mock.callCount(), 0)
  assert.deepEqual(error.mock.calls.map(call => call.arguments), [
    ['cloud_ai_config_invalid'],
    ['cloud_ai_maintenance_failed'],
  ])
})
