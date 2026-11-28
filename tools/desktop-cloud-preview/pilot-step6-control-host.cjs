'use strict'

const { runCli } = require('./pilot-step4-control-host.cjs')

if (require.main === module) {
  runCli(process.argv.slice(2), { profile: 'step6' }).then(code => { process.exitCode = code }).catch(() => {
    console.error('FAIL SALAD_STEP6_CONTROL_HOST')
    process.exitCode = 1
  })
}
