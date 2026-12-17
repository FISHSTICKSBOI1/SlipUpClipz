'use strict'

// Step 4 attempt 3: the launcher guard (180 s to the first heartbeat, then 90 s staleness) fired while the
// operator typed the token values, because the supervisor only beats after composition. These tests pin the
// control-host setup heartbeat and the fixed-enum setup reason.

const assert = require('node:assert/strict')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { link, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { startSetupHeartbeat } = require('../../tools/desktop-cloud-preview/pilot-step4-control-host.cjs')
const { runCli, setupFailure, setupReasons } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')

const group = 'slipupclipz-cloud-desktop-synthetic-step4-ab1234'
const absent = () => { throw Object.assign(Error('absent'), { code: 'ENOENT' }) }

test('setup heartbeat stops at the startup deadline so a stalled prompt goes stale for the guard', async () => {
  const writes = []
  let clock = 0
  const stop = startSetupHeartbeat('out', { until: 3, inspect: absent, write: (_, value) => writes.push(value),
    now: () => clock++, intervalMs: 5 })
  await delay(60)
  stop()
  assert.deepEqual(writes, ['0', '1', '2'])
  const late = []
  startSetupHeartbeat('out', { until: 10, inspect: absent, write: (_, value) => late.push(value), now: () => 10 })()
  assert.deepEqual(late, [], 'no beat once the deadline has passed')
})

test('setup heartbeat refuses to write through a link to another file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'step4-link-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'receipt.json'), 'receipt')
  await link(join(dir, 'receipt.json'), join(dir, 'heartbeat'))
  assert.throws(() => startSetupHeartbeat(dir, { until: Date.now() + 60_000 }), error => error.setupReason === 'RUN_BINDING')
  assert.equal(await readFile(join(dir, 'receipt.json'), 'utf8'), 'receipt')
  const symlinkLike = { isFile: () => false, nlink: 1 }
  assert.throws(() => startSetupHeartbeat('out', { until: 1e12, inspect: () => symlinkLike }),
    error => error.setupReason === 'RUN_BINDING')
})

test('setup heartbeat writes the supervisor format at once and on its interval until stopped', async () => {
  const writes = []
  let clock = 1_000
  const stop = startSetupHeartbeat('out', { until: 1e12, inspect: absent, write: (file, value) => writes.push([file, value]), now: () => clock++, intervalMs: 15 })
  assert.deepEqual(writes[0], [join('out', 'heartbeat'), '1000'])
  await delay(70)
  stop()
  const count = writes.length
  assert.ok(count >= 3, 'interval beats')
  assert.ok(writes.every(([file, value]) => file === join('out', 'heartbeat') && /^\d+$/.test(value)))
  await delay(50)
  assert.equal(writes.length, count, 'no beat after stop')
})

test('setup heartbeat swallows write errors and refuses a missing output directory', async () => {
  const stop = startSetupHeartbeat('out', { until: 1e12, inspect: absent, write: () => { throw Error('disk') }, intervalMs: 10 })
  await delay(30)
  stop()
  assert.throws(() => startSetupHeartbeat(undefined, { until: 1e12 }), error => error.setupReason === 'RUN_BINDING')
  assert.throws(() => startSetupHeartbeat('out', {}), error => error.setupReason === 'RUN_BINDING')
})

test('setup heartbeat writes a real file the launcher guard can parse', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'step4-beat-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const before = Date.now()
  const stop = startSetupHeartbeat(dir, { until: Date.now() + 60_000 })
  stop()
  const beat = Number((await readFile(join(dir, 'heartbeat'), 'utf8')).trim())
  assert.ok(Number.isSafeInteger(beat) && beat >= before && beat <= Date.now())
})

test('setupFailure tags once, keeps the innermost reason and rejects unknown reasons', () => {
  const inner = setupFailure('TOKEN_INPUT', Error('x'))
  assert.equal(setupFailure('CONTROL_HOST', inner).setupReason, 'TOKEN_INPUT')
  assert.equal(setupFailure('EMERGENCY', 'not an error').setupReason, 'EMERGENCY')
  assert.throws(() => setupFailure('SECRET_VALUE', Error('x')))
  assert.ok(setupReasons.has('OTHER'))
})

test('composed setup failures print only the fixed reason, never the error text', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'step4-reason-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateFile = join(dir, 'retirement-private.pem')
  const publicFile = join(dir, 'retirement-public.pem')
  await writeFile(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  await writeFile(publicFile, publicKey.export({ type: 'spki', format: 'pem' }))
  const secretText = 'token-value-abc C:\\private\\path'
  const cases = [
    [setupFailure('EMERGENCY', Error(secretText)), 'EMERGENCY'],
    [setupFailure('TOKEN_INPUT', Error(secretText)), 'TOKEN_INPUT'],
    [Object.assign(Error(secretText), { setupReason: 'token-value-abc' }), 'OTHER'],
    [Error(secretText), 'OTHER'],
  ]
  for (const [error, reason] of cases) {
    const output = []
    const code = await runCli(['run', group, randomUUID(), randomUUID(), '5', privateFile, publicFile, dir,
      '--watchdog-dpapi', 'fixture', '--profile', 'step4', '--log-attested-synthetic'], {
      readSecret: () => 'fake-watchdog-key', output: line => output.push(line),
      compose: async () => { throw error },
    })
    assert.equal(code, 1)
    assert.deepEqual(output, [`FAIL SALAD_STEP4 stage=setup http=0 reason=${reason}`])
  }
})
