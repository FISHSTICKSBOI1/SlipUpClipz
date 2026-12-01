'use strict'

const { createCloudAiEntry } = require('../lib/cloud-ai-entry.cjs')

// The website checkout will add this _redirects rewrite above its catch-all:
// /cloud-ai/*  /.netlify/functions/cloud-ai  200
exports.handler = createCloudAiEntry({
  env: process.env,
  createRuntime(env) {
    const { createCloudAiRuntimeFromEnv } = require('../lib/cloud-ai/runtime.cjs')
    return createCloudAiRuntimeFromEnv(env)
  },
})
