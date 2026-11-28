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

    for (const name of ['verified capture', 'exit proof denial', 'deadline while queued', 'deadline after assignment',
      'bad WAV', 'SHA mismatch', 'interrupted upload', 'cancel before assignment', 'cancel after assignment']) {
      await t.test(name, async t => {
        const { control, audit, mediaDir, session, binding, logsFile, assignWorker,
          group, instanceId, machineId, project, leaseId, deadline, appConfig, tls } =
          await harness.start(pgBin, cleanup => t.after(cleanup))
        assert.equal(session.subject, fixture.owner)
        assert.equal(session.expiresAt, deadline)
        const client = (method, path, body, headers) => request(control.desktopPort, api + path, { method,
          body, ca: tls.ca, checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
          headers: { authorization: 'Bearer ' + session.token, ...headers } })
        const jobPath = id => '/jobs/' + id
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

        const ref = { consentId: session.consentId, sha256: fixture.referenceSha256, requestDigest: fixture.promptDigest }
        assert.equal((await client('POST', '/references', { ...ref, sha256: '0'.repeat(64) })).status, 403)
        const grant = await client('POST', '/references', ref)
        assert.equal(grant.status, 200, JSON.stringify(grant.value))
        const referenceId = grant.value.referenceId
        const wrongReference = Buffer.from(reference)
        wrongReference[wrongReference.length - 1] ^= 1
        assert.equal((await client('POST', '/references/' + referenceId, wrongReference)).status, 403)
        assert.equal((await client('POST', '/references/' + referenceId, reference)).status, 200)
        const input = { referenceId, consentId: session.consentId, idempotencyKey: randomUUID(), text, refText }
        assert.equal((await client('POST', '/jobs', { ...input, text: 'Different prompt.' })).status, 403)
        const submissions = await Promise.all([client('POST', '/jobs', input), client('POST', '/jobs', input)])
        const { status, value: admitted } = submissions[0]
        assert.equal(status, 200, JSON.stringify(admitted))
        assert.deepEqual(submissions[0], submissions[1])
        assert.equal(admitted.status, 'queued')
        assert.deepEqual((await client('GET', '/balance')).value, { available: 0, reserved: 1 })
        const id = admitted.id
        if (name === 'cancel before assignment') {
          assert.equal((await client('DELETE', jobPath(id))).value.status, 'cancelled')
          assert.deepEqual((await client('GET', '/balance')).value, { available: 1, reserved: 0 })
          assert.equal((await client('POST', '/jobs', { ...input, idempotencyKey: randomUUID() })).status, 409)
        }

        if (name === 'deadline while queued') {
          const windowAt = Date.now()
          control.observeSupervisor({ runDeadline: windowAt + 150, windowAt, monotonicAt: performance.now() })
        } else if (name !== 'cancel before assignment') {
          const { workerCall, assignment, issued, workerKey } = await assignWorker(id)
          assert.deepEqual((await client('GET', '/capacity')).value, { phase: 'ready' })

          if (name === 'verified capture') {
            const repository = createPostgresRepository({ config: appConfig, pool: audit })
            const forged = { executionId: assignment.executionId, terminal: true, fenced: true, durable: true,
              evidence: { kind: 'synthetic-step6', protocol: 'slipup-cloud-step6-v1', receiptId: randomUUID(),
                sha256: 'a'.repeat(64), profileDigest: PROFILE_DIGEST, resultSha256: 'b'.repeat(64) } }
            assert.equal(await repository.complete({ id, ack: forged, at: Date.now() }), false)
            assert.deepEqual((await client('GET', '/balance')).value, { available: 0, reserved: 1 })
          }
          if (name === 'cancel after assignment') {
            assert.equal((await client('DELETE', jobPath(id))).value.status, 'cancelled')
            assert.deepEqual((await client('GET', '/balance')).value, { available: 1, reserved: 0 })
          }
          if (name === 'deadline after assignment') {
            const windowAt = Date.now()
            control.observeSupervisor({ runDeadline: windowAt + 100, windowAt, monotonicAt: performance.now() })
            await sleep(175)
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
            if (name === 'verified capture') {
              assert.deepEqual((await workerCall(uploadPath, wav, headers)).value, { pending: true })
              assert.deepEqual((await client('GET', '/balance')).value, { available: 0, reserved: 1 })
            }
            writeFileSync(logsFile, JSON.stringify([log]))
            result = await workerCall(uploadPath, wav, headers)
          }
          if (name === 'verified capture') {
            assert.deepEqual(result, { status: 200, value: { received: true } })
            const receipt = JSON.parse(readFileSync(join(mediaDir, 'receipt.json'), 'utf8'))
            assert.equal(receipt.sha256, digest(wav))
            assert.equal(receipt.jobId, id)
            assert.equal(receipt.executionId, assignment.executionId)
            const audio = await client('GET', jobPath(id) + '/audio')
            assert.equal(audio.status, 200)
            assert.equal(digest(audio.value), receipt.sha256)
            assert.equal(control.verifiedResult(binding), true)
            assert.equal((await workerCall(uploadPath, wav, headers)).status, 403)
          } else if (result) {
            assert.equal(result.status, 403)
          }
        }

        const expected = name === 'verified capture' ? 'succeeded' : name.startsWith('cancel') ? 'cancelled' : 'failed'
        await poll(() => client('GET', jobPath(id)), result => result.value.status === expected)
        const { rows } = await audit.query('SELECT kind FROM cloud_ai.ledger_entries WHERE job_id=$1 ORDER BY kind', [id])
        const captured = expected === 'succeeded'
        assert.deepEqual(rows.map(r => r.kind), captured ? ['capture', 'reserve'] : ['release', 'reserve'])
        assert.deepEqual((await client('GET', '/balance')).value, { available: captured ? 0 : 1, reserved: 0 })
        assert.equal((await client('POST', '/jobs', input)).value.id, id)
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
