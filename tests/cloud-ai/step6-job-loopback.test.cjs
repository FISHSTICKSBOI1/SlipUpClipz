'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const https = require('node:https')
const { checkServerIdentity } = require('node:tls')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')
const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')
const { fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { digest, PROFILE_DIGEST } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')

const { prepareLoopback, request, poll, wavFixture, executionLog, reference, text, refText } =
  require('./live-rehearsal/step6-fixtures.cjs')
const api = '/cloud-ai'
const pilot = '/internal/cloud-ai/pilot'
const host = '127.0.0.1'
const pgBin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL
test('Step 6 settles one synthetic desktop job over the real PostgreSQL and v5 mTLS paths',
  { skip: !pgBin || !openssl, timeout: 180_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'slipup-step6-'))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }))
    const harness = prepareLoopback(root, openssl)
    const { fakeCalls } = harness
    let previousToken

    for (const name of ['verified capture', 'earliest consent cutoff', 'receipt recovery', 'exit proof denial',
      'deadline while queued', 'deadline after assignment',
      'bad WAV', 'SHA mismatch', 'settlement failure', 'interrupted upload', 'cancel before assignment', 'cancel versus assignment',
      'cancel after assignment']) {
      await t.test(name, async t => {
        const { control, audit, mediaDir, session, binding, logsFile, assignWorker, enrollWorker,
          group, instanceId, machineId, project, leaseId, deadline, appConfig, tls } =
          await harness.start(pgBin, cleanup => t.after(cleanup), name === 'earliest consent cutoff'
            ? { sessionMs: 120_000 } : undefined)
        const normalCapture = ['verified capture', 'earliest consent cutoff'].includes(name)
        assert.equal(session.subject, fixture.owner)
        assert.equal(session.expiresAt, deadline)
        const client = (method, path, body, headers) => request(control.desktopPort, api + path, { method,
          body, ca: tls.ca, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
          headers: { authorization: 'Bearer ' + session.token, ...headers } })
        const key = randomUUID()
        const jobPath = '/step6/' + key
        assert.deepEqual((await client('POST', '/capacity')).value, { phase: 'allocating' })
        control.observeSupervisor({ phase: 'downloading' })
        assert.deepEqual((await client('GET', '/capacity')).value, { phase: 'downloading' })

        if (!previousToken) {
          assert.equal((await client('GET', '/balance', undefined, { host: 'external.invalid' })).status, 403)
          await assert.rejects(request(control.desktopPort, api + '/balance', { host: '127.0.0.2', ca: tls.ca }), { code: 'ECONNREFUSED' })
          const outside = Buffer.from(JSON.stringify({ subject: 'non-pilot', cloudAllowed: true })).toString('base64url')
          assert.equal((await client('GET', '/balance', undefined, { authorization: 'Bearer ' + outside })).status, 401)
          // Advance the authenticator clock only for this probe.
          const clock = t.mock.method(Date, 'now', () => deadline)
          try { assert.equal((await client('GET', '/balance')).status, 401) }
          finally { clock.mock.restore() }
        } else {
          assert.equal((await client('GET', '/balance', undefined, { authorization: 'Bearer ' + previousToken })).status, 401)
        }
        previousToken = session.token

        const input = { audioWav: reference.toString('base64'), text, refText }
        assert.equal((await client('POST', jobPath, { ...input, audioWav: 'AA==' })).status, 403)
        assert.equal((await client('POST', jobPath, { ...input, text: 'Different prompt.' })).status, 403)
        const submissions = await Promise.all([client('POST', jobPath, input), client('POST', jobPath, input)])
        const { status, value: admitted } = submissions[0]
        assert.equal(status, 200, JSON.stringify(admitted))
        assert.deepEqual(submissions[0], submissions[1])
        assert.equal(admitted.status, 'queued')
        assert.equal(admitted.id, key)
        assert.deepEqual((await client('GET', '/balance')).value, { available: 1, reserved: 0 })
        assert.equal((await audit.query('SELECT * FROM cloud_ai.reference_uploads')).rowCount, 0)
        assert.equal((await audit.query('SELECT * FROM cloud_ai.ledger_entries')).rowCount, 0)
        assert.equal((await client('GET', jobPath)).value.id, key)
        let id
        if (name === 'cancel before assignment') {
          assert.equal((await client('DELETE', jobPath)).value.status, 'cancelled')
          assert.deepEqual((await client('GET', '/balance')).value, { available: 1, reserved: 0 })
          assert.equal((await client('POST', '/step6/' + randomUUID(), input)).status, 409)
        }

        if (name === 'deadline while queued') {
          const { workerCall } = await enrollWorker()
          const windowAt = Date.now()
          control.observeSupervisor({ attestationCutoff: windowAt + 100, windowAt, monotonicAt: performance.now() })
          await sleep(175)
          assert.deepEqual(await workerCall('assignment'), { status: 200, value: null })
        } else if (name === 'cancel versus assignment') {
          const { workerCall } = await enrollWorker()
          const [assigned, cancelled] = await Promise.all([workerCall('assignment'), client('DELETE', jobPath)])
          assert.equal(cancelled.value.status, 'cancelled')
          if (assigned.value?.executionId) assert.equal((await workerCall('reference/' + assigned.value.executionId)).status, 403)
        } else if (name !== 'cancel before assignment') {
          const mintedAfter = Date.now()
          const { workerCall, assignment, issued, workerKey } = await assignWorker(key, undefined,
            { consume: name !== 'deadline after assignment' })
          id = assignment.jobId
          const { rows: [grant] } = await audit.query('SELECT expires_at FROM cloud_ai.reference_uploads')
          assert.ok(grant.expires_at.getTime() <= Date.now() + 300_000)
          assert.ok(grant.expires_at.getTime() >= Math.min(deadline, mintedAfter + 290_000))
          assert.deepEqual((await client('GET', '/capacity')).value, { phase: 'ready' })

          if (normalCapture) {
            const repository = createPostgresRepository({ config: appConfig, pool: audit })
            const forged = { executionId: assignment.executionId, terminal: true, fenced: true, durable: true,
              evidence: { kind: 'synthetic-step6', protocol: 'slipup-cloud-step6-v1', receiptId: randomUUID(),
                sha256: 'a'.repeat(64), profileDigest: PROFILE_DIGEST, resultSha256: 'b'.repeat(64) } }
            assert.equal(await repository.complete({ id, ack: forged, at: Date.now() }), false)
            assert.deepEqual((await client('GET', '/balance')).value, { available: 0, reserved: 1 })
          }
          if (name === 'cancel after assignment') {
            assert.equal((await client('DELETE', jobPath)).value.status, 'cancelled')
            assert.deepEqual((await client('GET', '/balance')).value, { available: 1, reserved: 0 })
          }
          if (name === 'deadline after assignment') {
            const windowAt = Date.now()
            control.observeSupervisor({ runDeadline: windowAt + 100, windowAt, monotonicAt: performance.now() })
            await sleep(175)
            assert.equal((await workerCall('reference/' + assignment.executionId)).status, 403)
          }
          const log = executionLog({ project, group, instanceId,
            machineId: name === 'exit proof denial' ? 'wrong-machine' : machineId })
          const wav = name === 'bad WAV' ? Buffer.from('invalid') : wavFixture()
          const headers = { 'x-pilot-generation': binding.generationId, 'x-pilot-lease': leaseId,
            'x-pilot-sha256': name === 'SHA mismatch' ? '0'.repeat(64) : digest(wav) }
          const uploadPath = 'result/' + assignment.executionId
          let result
          if (name === 'interrupted upload') {
            const req = https.request({ host, port: control.workerPort, path: pilot + '/' + uploadPath, method: 'POST',
              ca: tls.ca, key: workerKey, cert: issued.value.certificate, headers: { ...headers, 'content-length': wav.length } })
            req.on('error', () => {})
            req.write(wav.subarray(0, 64))
            await sleep(200)
            req.destroy()
          } else {
            if (name === 'receipt recovery') require('node:fs').mkdirSync(join(mediaDir, 'receipt.json'))
            let settlement
            if (name === 'settlement failure') {
              const { Client } = require('../../netlify/lib/cloud-ai/node_modules/pg')
              const query = Client.prototype.query
              settlement = t.mock.method(Client.prototype, 'query', function (sql, values, ...args) {
                if (typeof sql === 'string' && sql.includes('INSERT INTO cloud_ai.ledger_entries') &&
                    values?.[3] === 'capture') throw Error('fixture settlement failure')
                return query.call(this, sql, values, ...args)
              })
            }
            if (name === 'verified capture') {
              assert.deepEqual((await workerCall(uploadPath, wav, headers)).value, { pending: true })
              assert.deepEqual((await client('GET', '/balance')).value, { available: 0, reserved: 1 })
            }
            writeFileSync(logsFile, JSON.stringify([log]))
            try { result = await workerCall(uploadPath, wav, headers) }
            finally {
              if (settlement) {
                assert.ok(settlement.mock.calls.some(call => call.arguments[1]?.[3] === 'capture'))
                settlement.mock.restore()
              }
            }
          }
          if (normalCapture) {
            assert.deepEqual(result, { status: 200, value: { received: true } })
            const receipt = JSON.parse(readFileSync(join(mediaDir, 'receipt.json'), 'utf8'))
            assert.equal(receipt.sha256, digest(wav))
            assert.equal(receipt.jobId, id)
            assert.equal(receipt.executionId, assignment.executionId)
            const audio = await client('GET', jobPath + '/audio')
            assert.equal(audio.status, 200)
            assert.equal(digest(audio.value), receipt.sha256)
            assert.equal(control.verifiedResult(binding), true)
            assert.equal((await workerCall(uploadPath, wav, headers)).status, 403)
            control.observeSupervisor({ phase: 'stopping' })
            await control.openRetrieval(Date.now())
            assert.equal((await client('GET', jobPath + '/audio')).status, 200)
            assert.equal((await client('GET', jobPath)).value.status, 'succeeded')
            assert.equal((await client('DELETE', jobPath)).status, 403)
            assert.equal((await client('POST', jobPath, input)).status, 403)
            await assert.rejects(workerCall('assignment'), { code: 'ECONNREFUSED' })
            if (name === 'earliest consent cutoff') {
              const atConsent = t.mock.method(Date, 'now', () => deadline)
              try {
                assert.equal((await client('GET', jobPath)).status, 200)
                assert.equal((await client('GET', jobPath + '/audio')).status, 403)
              } finally { atConsent.mock.restore() }
            } else {
              await audit.query("UPDATE cloud_ai.jobs SET output_expires_at=clock_timestamp() - interval '1 second' WHERE job_id=$1", [id])
              assert.equal((await client('GET', jobPath + '/audio')).status, 410)
            }
            const expiredAt = Date.now() + 600_001
            const clock = t.mock.method(Date, 'now', () => expiredAt)
            try { assert.equal((await client('GET', jobPath)).status, 401) }
            finally { clock.mock.restore() }
          } else if (name === 'receipt recovery') {
            assert.equal(result.status, 403)
            require('node:fs').rmdirSync(join(mediaDir, 'receipt.json'))
            const { execFileSync } = require('node:child_process')
            const { dirname } = require('node:path')
            assert.match(execFileSync(process.execPath, [join(__dirname, '../../tools/desktop-cloud-preview/pilot-step6-control-host.cjs'),
              'recover-receipt', dirname(mediaDir)], { encoding: 'utf8' }), /PASS STEP6_RECEIPT_RECOVERED/)
            assert.equal(JSON.parse(readFileSync(join(mediaDir, 'receipt.json'), 'utf8')).jobId, id)
          } else if (result) {
            assert.equal(result.status, 403)
          }
        }

        const expected = normalCapture || name === 'receipt recovery' ? 'succeeded'
          : name.startsWith('cancel') ? 'cancelled' : 'failed'
        await poll(() => client('GET', jobPath), result => result.value.status === expected)
        const { rows } = await audit.query('SELECT kind FROM cloud_ai.ledger_entries ORDER BY kind')
        const captured = expected === 'succeeded'
        assert.deepEqual(rows.map(r => r.kind), captured ? ['capture', 'reserve'] :
          id || (name === 'cancel versus assignment' && rows.length) ? ['release', 'reserve'] : [])
        if (!captured) assert.ok(!require('node:fs').existsSync(join(mediaDir, 'receipt.json')))
        if (['exit proof denial', 'bad WAV', 'SHA mismatch', 'interrupted upload'].includes(name)) {
          const reason = { 'exit proof denial': 'exit_labels', 'bad WAV': 'wav_invalid',
            'SHA mismatch': 'sha_mismatch', 'interrupted upload': 'write_failed' }[name]
          const denials = readFileSync(join(mediaDir, 'result-denials.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
          assert.ok(denials.some(denial => denial.reason === reason))
        }
      })
    }
    assert.ok(!readFileSync(fakeCalls, 'utf8').includes('/start'))
  })
