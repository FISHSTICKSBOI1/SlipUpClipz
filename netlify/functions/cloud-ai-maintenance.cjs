'use strict'

const { createMaintenanceEntry } = require('../lib/cloud-ai-maintenance-entry.cjs')

exports.config = { schedule: '*/5 * * * *' }

exports.handler = createMaintenanceEntry({
  env: process.env,
  loadRuntime: () => require('../lib/cloud-ai/runtime.cjs'),
})
