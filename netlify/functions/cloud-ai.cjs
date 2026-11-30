'use strict'

const { createCloudAiEntry } = require('../lib/cloud-ai-entry.cjs')

// The website checkout will add this _redirects rewrite above its catch-all:
// /cloud-ai/*  /.netlify/functions/cloud-ai  200
exports.handler = createCloudAiEntry({
  env: process.env,
  // TODO(01): Inject createCloudAiRuntimeFromEnv from ../lib/cloud-ai/runtime.cjs when 01 ships it.
  createRuntime() {
    throw new Error('runtime_not_configured')
  },
})
