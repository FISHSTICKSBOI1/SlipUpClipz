'use strict'

const { resolve } = require('node:path')
const cloudAiDir = resolve(__dirname, '../netlify/lib/cloud-ai')
const loadPg = () => require(require.resolve('pg', { paths: [cloudAiDir] }))

// No connection on import, npm test, or invocation without the explicit switch.
async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === '--check-files') {
    let available = false
    try { available = typeof loadPg().Client === 'function' } catch { /* Redacted. */ }
    process.stdout.write(`${available ? 'PASS' : 'FAIL'} driver_resolution\n`)
    try {
      const { inspectPrivateConfigFiles } = require('../netlify/lib/cloud-ai/database-config.cjs')
      const statuses = inspectPrivateConfigFiles()
      for (const s of statuses) process.stdout.write(`${s.purpose} ${s.stage} ${s.category}\n`)
      return available && statuses.every(s => s.category === 'file_exists') ? 0 : 1
    } catch { process.stderr.write('FAIL config_module_load\n'); return 1 }
  }
  if (args.length !== 1 || args[0] !== '--connect-read-only') {
    process.stderr.write('Live verification requires --connect-read-only and explicit user authorization.\n')
    return 2
  }
  let stage = 'driver_resolution'
  try {
    const { Client } = loadPg()
    stage = 'verifier_module_load'
    const { verifyBoth } = require('../netlify/lib/cloud-ai/database-verify.cjs')
    stage = 'configuration_load'
    const results = await verifyBoth({ Client })
    let pass = true
    for (const result of results) {
      for (const [name, value] of Object.entries({ connected: result.connected, completed: result.completed, ...result.checks })) {
        process.stdout.write(`${value ? 'PASS' : 'FAIL'} ${result.role} ${name}\n`)
        if (!value) pass = false
      }
    }
    return pass ? 0 : 1
  } catch (failure) {
    const { DatabaseConfigError } = require('../netlify/lib/cloud-ai/database-config.cjs')
    if (failure instanceof DatabaseConfigError) {
      process.stderr.write(`FAIL ${failure.purpose} ${failure.stage} ${failure.category}\n`)
    } else process.stderr.write(`FAIL ${stage}\n`)
    return 1
  }
}
if (require.main === module) main().then(code => { process.exitCode = code }).catch(() => { process.exitCode = 1 })
module.exports = { main }
