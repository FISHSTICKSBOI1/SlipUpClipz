'use strict'

const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { prepareLoopback } = require('./live-rehearsal/step6-fixtures.cjs')

const pgBin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL

test('Step 6 completion measures both fresh fences with disposable PostgreSQL and OpenSSL',
  { skip: !pgBin || !openssl, timeout: 75_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'slipup-completion-'))
    let stop
    t.after(async () => {
      try { await stop?.() }
      finally { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) }
    })
    const harness = prepareLoopback(root, openssl)
    const { control, enrollWorker } = await harness.start(pgBin, cleanup => { stop = cleanup })
    assert.equal(readFileSync(control.completionEvidence, 'utf8'), '')
    await enrollWorker()
    const evidence = JSON.parse(readFileSync(control.completionEvidence, 'utf8'))
    t.diagnostic(JSON.stringify(evidence))
    assert.deepEqual(Object.keys(evidence).sort(), ['arrivalUtc', 'outcome', 'response', 'steps', 'totalMs'])
    assert.equal(evidence.response, 'finish')
    assert.equal(evidence.outcome, 'issued')
    assert.ok(Number.isFinite(Date.parse(evidence.arrivalUtc)))
    assert.deepEqual(evidence.steps.map(step => step.name),
      ['db_read', 'inventory_precheck', 'consume', 'sign', 'inventory_postcheck', 'register'])
    for (const step of evidence.steps) {
      assert.deepEqual(Object.keys(step).sort(), ['elapsedMs', 'name', 'outcome', 'startMs'])
      assert.equal(step.outcome, 'completed')
      assert.ok(step.elapsedMs >= 0 && step.startMs >= 0)
    }
    assert.ok(evidence.totalMs < 2000, `origin took ${evidence.totalMs} ms against a 4 s worker budget`)

    assert.equal(control.pendingShouldInterrupt(), false)
    control.observeSupervisor({ phase: 'stopping' })
    assert.equal(control.shouldStop(), true)
    assert.equal(control.pendingShouldInterrupt(), false)
  })
