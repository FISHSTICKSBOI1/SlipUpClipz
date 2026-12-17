'use strict'

const { createCloudAiEntry } = require('../lib/cloud-ai-entry.cjs')
const { safeLog } = require('../lib/auth/cloud-ai-policy.cjs')

exports.handler = createCloudAiEntry({
  env: process.env,
  loadRuntime: () => require('../lib/cloud-ai/runtime.cjs'),
  createRuntime(env, { createCloudAiRuntimeFromEnv }) {
    return createCloudAiRuntimeFromEnv(env, {
      telemetry: record => safeLog('cloud_ai_request', record),
    })
  },
})
