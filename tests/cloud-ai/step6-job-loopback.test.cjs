'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const https = require('node:https')
const net = require('node:net')
const { checkServerIdentity } = require('node:tls')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')
const { Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')
const { createPilotEnrollmentKey } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { digest, PROFILE_DIGEST } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const { tokenHash, readLogItems } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { step5Target, saladApi } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const desktop = require('../../netlify/lib/cloud-ai/step6-desktop.cjs')

const pgBin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL
const host = '127.0.0.1'
const api = '/cloud-ai'
const pilot = '/internal/cloud-ai/pilot'
const text = 'The lantern is ready.'
const refText = 'The little paper boat sailed across the quiet pond.'
const reference = readFileSync(join(__dirname, '../../tools/gpu-smoke/reference.espeak-ng.wav'))

function certificates(root) {
  const run = args => execFileSync(openssl, args, { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 5000 })
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=Disposable Step6 CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem'])
  run(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=pilot',
    '-keyout', 'server.key', '-out', 'server.csr'])
  writeFileSync(join(root, 'server.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1', '-days', '1',
    '-extfile', 'server.ext', '-out', 'server.pem'])
}

function request(port, path, { method = 'POST', body, headers, ...tls }) {
  const type = Buffer.isBuffer(body) ? 'audio/wav' : body ? 'application/json' : undefined
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ? JSON.stringify(body) : '')
  return new Promise((resolve, reject) => {
    const req = https.request({ host, port, path, method, agent: false, ...tls,
      headers: { ...(type && { 'content-type': type }), 'content-length': bytes.length, ...headers },
    }, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        const data = Buffer.concat(chunks)
        resolve({ status: res.statusCode, value: data.length && res.headers['content-type'] === 'application/json'
          ? JSON.parse(data) : data })
      } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.setTimeout(10_000, () => req.destroy(Error('request timeout')))
    req.end(bytes)
  })
}

async function poll(read, predicate) {
  const until = performance.now() + 4500
  for (;;) {
    const value = await read()
    if (predicate(value)) return value
    if (performance.now() >= until) assert.fail('state did not settle: ' + JSON.stringify(value))
    await sleep(40)
  }
}

function wavFixture() {
  const wav = Buffer.alloc(44 + 24_000)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24_000, 24)
  wav.writeUInt32LE(48_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(24_000, 40)
  wav.writeInt16LE(42, 44)
  return wav
}

test('Step 6 settles one synthetic desktop job over the real PostgreSQL and v5 mTLS paths',
  { skip: !pgBin || !openssl, timeout: 180_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'slipup-step6-'))
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }))
    const fakeCalls = join(root, 'fake-salad.jsonl')
    Object.assign(process.env, { REHEARSAL_DIR: root, REHEARSAL_LOG: fakeCalls, REHEARSAL_MODE: 'step5-job' })
    require('./live-rehearsal/salad-fake-preload.cjs')
    const snapshotFile = join(root, 'step5-inventory.json')
    const logsFile = join(root, 'step5-logs.json')
    let appConfig
    const startDesktop = desktop.startStep6Desktop
    t.mock.method(desktop, 'startStep6Desktop', options => {
      appConfig = options.appConfig
      return startDesktop(options)
    })
    const { startControlHost, certificateSigner, pilotTls } = require('../../tools/desktop-cloud-preview/pilot-step4-control-host.cjs')
    const { createSaladEnrollmentInventory } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
    certificates(root)
    const tls = pilotTls(root, readFileSync(join(root, 'ca.pem'), 'utf8'))
    let previousToken

    for (const name of ['verified capture', 'exit proof denial', 'deadline while queued', 'deadline after assignment',
      'bad WAV', 'SHA mismatch', 'interrupted upload', 'cancel before assignment', 'cancel after assignment']) {
      await t.test(name, async t => {
        const runDir = join(root, randomUUID())
        mkdirSync(runDir)
        const group = 'slipupclipz-cloud-desktop-synthetic-step5-aabbcc'
        const groupId = randomUUID()
        const leaseId = randomUUID()
        const deadline = Date.now() + 70_000
        const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'fixture-id', TUNNEL_SERVICE_TOKEN_SECRET: 'fixture-secret' }
        const hashes = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenHash(value)]))
        const params = { group, leaseId, caPem: tls.ca, startupDeadline: deadline,
          enrollHost: 'pilot-enroll.slipupclipz.com', workerHost: 'pilot-worker.slipupclipz.com' }
        const target = { ...step5Target(params, hashes, groupId), hourlyMicros: 100_000 }
        const { project, organization, image } = target
        const binding = { organization, project, groupId, leaseId, deadline, generationId: randomUUID(),
          instanceId: randomUUID(), machineId: 'fixture-machine' }
        const { instanceId, machineId } = binding
        const policy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target, fixtures: [fixture] })
        const { publicKey: watchdogPublicKey } = generateKeyPairSync('ed25519')
        const probe = net.createServer().listen(0, host)
        await once(probe, 'listening')
        const pgPort = probe.address().port
        await new Promise(resolve => probe.close(resolve))

        const record = { name: group, id: groupId, organization_name: organization, project_name: project,
          replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
          startup_probe: target.startup_probe, readiness_probe: target.readiness_probe, liveness_probe: target.liveness_probe,
          container: { image, command: target.command, image_caching: true, environment_variables: { ...target.environment, ...tokens },
            resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass] } },
          current_state: { status: 'running', instance_status_counts: {
            running_count: 1, allocating_count: 0, creating_count: 0, stopping_count: 0,
          } } }
        writeFileSync(snapshotFile, JSON.stringify({ record, instances: [{ id: instanceId, machine_id: machineId, state: 'running' }] }))
        writeFileSync(logsFile, '[]')
        const key = 'fixture-api-key'
        const salad = saladApi({ group, key })
        const control = await startControlHost({ profile: 'step6', root: runDir, pgBin, pgPort,
          workerPort: 0, enrollmentPort: 0, desktopPort: 0, tls, target, binding,
          startupDeadline: deadline, syntheticPolicy: policy, watchdogPublicKey, armIsCurrent: async () => true,
          readInventory: createSaladEnrollmentInventory({ group, groupId, key }),
          readExecutionLogs: options => readLogItems(salad, options), signCertificate: certificateSigner({ root: runDir, openssl, tls }) })
        const audit = new Pool({ ...appConfig, max: 1 })
        t.after(async () => { await audit.end(); await control.stop() })
        const mediaDir = join(runDir, 'step6-media')
        const session = JSON.parse(readFileSync(join(mediaDir, 'desktop-session.json'), 'utf8'))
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
          assert.equal(await control.controller.reserveRunningAnchor(binding), true)
          assert.equal(await control.authority.claimOneShotStart({ group, groupId, leaseId, image, deadline,
            hourlyMicros: target.hourlyMicros }), true)
          const at = Date.now(), monotonicAt = performance.now()
          Object.assign(binding, await control.controller.latchRunningAnchor(binding,
            { start: at, at, monotonicAt, instanceId, machineId }))
          control.observeSupervisor({ phase: 'initializing', runDeadline: binding.runDeadline, windowAt: at, monotonicAt })
          await control.prepareGeneration(binding)
          const worker = createPilotEnrollmentKey()
          const fingerprint = digest(Buffer.from(worker.publicKey, 'base64url'))
          assert.equal(await control.controller.approve({ binding, keySha256: fingerprint }), true)
          const enroll = (path, body) => request(control.enrollmentPort, pilot + '/enrollment/' + path, { ca: tls.ca, body })
          const challenge = await enroll('challenge', { publicKey: worker.publicKey })
          assert.equal(challenge.status, 200, JSON.stringify(challenge.value))
          const { attestationId, nonce, binding: proofBinding } = challenge.value
          const issued = await enroll('complete', worker.prove({ binding: proofBinding, nonce, evidence: attestationId }))
          assert.equal(issued.status, 200, JSON.stringify(issued.value))
          const workerKey = worker.keyForTls().export({ type: 'pkcs8', format: 'pem' })
          const workerCall = (path, body, headers) => request(control.workerPort, pilot + '/' + path,
            { ca: tls.ca, key: workerKey, cert: issued.value.certificate, body, headers })
          const assigned = await workerCall('assignment')
          assert.equal(assigned.status, 200)
          const assignment = assigned.value
          assert.deepEqual(assignment, { ...fixture, jobId: id, executionId: assignment.executionId,
            generationId: binding.generationId, leaseId, text, refText, deadline: binding.runDeadline })
          const response = await workerCall('reference/' + assignment.executionId)
          assert.equal(digest(response.value), fixture.referenceSha256)
          control.observeSupervisor({ phase: 'ready' })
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
          const now = new Date().toISOString()
          const log = { resource: { type: 'container', labels: { project_name: project, container_group_name: group,
            instance_id: instanceId, machine_id: name === 'exit proof denial' ? 'wrong-machine' : machineId } },
          time: now, receive_time: now, json_log: { rehearsal: 'generated', duration_s: 0.5, gen_seconds: 0 } }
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
