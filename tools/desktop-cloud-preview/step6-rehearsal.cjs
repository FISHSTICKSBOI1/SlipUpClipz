'use strict'

const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')
const { withPackagedPreview, launchPreview } = require('./packaged-smoke.cjs')
const { prepareLoopback, poll, wavFixture, executionLog } = require('../../tests/cloud-ai/live-rehearsal/step6-fixtures.cjs')
const { digest } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')

async function rehearse(pgBin, openssl) {
  const root = mkdtempSync(join(tmpdir(), 'slipup-step6-desktop-'))
  try {
    const harness = prepareLoopback(root, openssl)
    await withPackagedPreview(async archive => {
      for (const scenario of ['restart and capture', 'retry without job ID', 'cancel', 'failure']) {
        const controller = new AbortController()
        const cleanup = []
        let launch
        try {
          const run = await harness.start(pgBin, fn => cleanup.push(fn))
          const { control, audit, mediaDir, assignWorker, binding, logsFile } = run
          control.observeSupervisor({ phase: 'downloading' })
          const profile = join(mediaDir, 'desktop-profile')
          const desktop = action => {
            launch = launchPreview(archive, [profile, 'step6', join(mediaDir, 'desktop-session.json'),
              join(root, 'ca.pem'), action], {
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
              onOutput: chunk => { output += chunk },
            })
            void launch.catch(() => {})
            return launch
          }
          const ledger = async () => (await audit.query('SELECT job_id,kind FROM cloud_ai.ledger_entries ORDER BY kind')).rows
          const pending = async () => {
            assert.deepEqual(await ledger(), [])
            assert.equal((await audit.query('SELECT * FROM cloud_ai.reference_uploads')).rowCount, 0)
            return readFileSync(join(profile, 'step6-pending-key'), 'utf8')
          }

          let output = ''
          let id, key
          if (scenario === 'cancel') {
            await desktop('cancel')
            await pending()
          } else {
            const retry = scenario === 'retry without job ID'
            const restarted = scenario === 'restart and capture'
            if (restarted) {
              assert.match(await desktop('queue'), /STEP6_QUEUE_CONFIRMED/)
              key = await pending()
              output = ''
            }
            if (retry) {
              mkdirSync(profile, { mode: 0o700 })
              key = randomUUID()
              writeFileSync(join(profile, 'step6-pending-key'), key, { mode: 0o600, flag: 'wx' })
            }
            desktop(retry ? 'retry' : restarted ? 'resume' : 'failure')
            const marker = restarted || retry ? 'STEP6_RECOVERY_CONFIRMED' : 'STEP6_QUEUE_CONFIRMED'
            await Promise.race([
              poll(() => output.includes(marker), Boolean, 30_000, controller.signal),
              launch.then(() => assert.fail('Desktop exited before ' + marker)),
            ])
            if (restarted) {
              // Keep the restarted panel queued beyond the previous ten-second poll budget.
              await Promise.race([
                sleep(11_000, undefined, { signal: controller.signal }),
                launch.then(() => assert.fail('Desktop exited while downloading')),
              ])
              assert.equal(await pending(), key)
            } else if (retry) assert.equal(await pending(), key)
            else key = await pending()
            const { workerCall, assignment } = await assignWorker(key)
            id = assignment.jobId
            writeFileSync(logsFile, JSON.stringify([executionLog(run)]))
            const success = restarted || retry
            const wav = success ? wavFixture() : Buffer.from('invalid')
            const result = await workerCall('result/' + assignment.executionId, wav, {
              'x-pilot-generation': binding.generationId, 'x-pilot-lease': binding.leaseId,
              'x-pilot-sha256': digest(wav),
            })
            assert.equal(result.status, success ? 200 : 403)
            const report = await launch
            if (success) {
              const receipt = JSON.parse(readFileSync(join(mediaDir, 'receipt.json'), 'utf8'))
              assert.equal(receipt.jobId, id)
              assert.equal(receipt.executionId, assignment.executionId)
              assert.equal(report.match(/STEP6_PREVIEW_SHA ([a-f0-9]{64})/)?.[1], receipt.sha256)
            }
          }
          const captured = ['restart and capture', 'retry without job ID'].includes(scenario)
          assert.deepEqual(await ledger(), id ? [
            { job_id: id, kind: captured ? 'capture' : 'release' }, { job_id: id, kind: 'reserve' },
          ] : [])
          const { rows } = await audit.query('SELECT held,balance FROM cloud_ai.accounts WHERE account_id=$1', [run.session.subject])
          assert.equal(Number(rows[0].held), 0)
          assert.equal(Number(rows[0].balance), captured ? 0 : 1)
          console.log('PASS Step 6 desktop ' + scenario)
        } finally {
          controller.abort()
          await launch?.catch(() => {})
          for (const close of cleanup.reverse()) await close()
        }
      }
    })
    const calls = readFileSync(harness.fakeCalls, 'utf8')
    assert.ok(!calls.includes('/start') && !calls.includes('"event":"blocked"'))
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
}

if (require.main === module) {
  const { SLIPUP_CLOUD_TEST_PG_BIN: pgBin, CLOUD_AI_TEST_OPENSSL: openssl } = process.env
  if (!pgBin || !openssl || process.argv.length !== 2) {
    console.error('Set SLIPUP_CLOUD_TEST_PG_BIN and CLOUD_AI_TEST_OPENSSL to run the offline rehearsal.')
    process.exitCode = 1
  } else {
    rehearse(pgBin, openssl).catch(error => { console.error(error); process.exitCode = 1 })
  }
}
