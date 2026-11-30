'use strict'

const assert = require('node:assert/strict')
const { promisify } = require('node:util')
const { execFile } = require('node:child_process')
const { join } = require('node:path')
const { test } = require('node:test')

test('packaged Step 6 preview recovers, plays verified WAV, cancels and releases on worker failure', {
  skip: !process.env.SLIPUP_CLOUD_TEST_PG_BIN || !process.env.CLOUD_AI_TEST_OPENSSL,
  timeout: 240_000,
}, async () => {
  const { stdout } = await promisify(execFile)(process.execPath,
    [join(__dirname, '../../tools/desktop-cloud-preview/step6-rehearsal.cjs')], { timeout: 230_000 })
  assert.deepEqual(stdout.trim().split(/\r?\n/), [
    'PASS Step 6 desktop restart and capture', 'PASS Step 6 desktop retry without job ID',
    'PASS Step 6 desktop cancel', 'PASS Step 6 desktop failure',
  ])
})
