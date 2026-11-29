'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const https = require('node:https')
const net = require('node:net')
const { join } = require('node:path')
const { mock } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')
const { Pool } = require('../../../netlify/lib/cloud-ai/node_modules/pg')
const { createPilotEnrollmentKey } = require('../../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const { createSyntheticPilotPolicy } = require('../../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { fixture } = require('../../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { digest } = require('../../../netlify/lib/cloud-ai/provider/profile.cjs')
const { tokenHash, readLogItems } = require('../../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { step5Target, saladApi } = require('../../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const desktop = require('../../../netlify/lib/cloud-ai/step6-desktop.cjs')

const host = '127.0.0.1'
const pilot = '/internal/cloud-ai/pilot'
const text = 'The lantern is ready.'
const refText = 'The little paper boat sailed across the quiet pond.'
const reference = readFileSync(join(__dirname, '../../../tools/gpu-smoke/reference.espeak-ng.wav'))

function certificates(root, openssl) {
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

async function poll(read, predicate, timeout = 4500, signal) {
  const until = performance.now() + timeout
  for (;;) {
    signal?.throwIfAborted()
    const value = await read()
    if (predicate(value)) return value
    if (performance.now() >= until) assert.fail('state did not settle: ' + JSON.stringify(value))
    await sleep(40, undefined, { signal })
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

function executionLog({ project, group, instanceId, machineId }) {
  const now = new Date().toISOString()
  return { resource: { type: 'container', labels: { project_name: project, container_group_name: group,
    instance_id: instanceId, machine_id: machineId } },
  time: now, receive_time: now, json_log: { rehearsal: 'generated', duration_s: 0.5, gen_seconds: 0 } }
}

function prepareLoopback(root, openssl) {
  const fakeCalls = join(root, 'fake-salad.jsonl')
  Object.assign(process.env, { REHEARSAL_DIR: root, REHEARSAL_LOG: fakeCalls, REHEARSAL_MODE: 'step5-job' })
  require('./salad-fake-preload.cjs')
  const snapshotFile = join(root, 'step5-inventory.json')
  const logsFile = join(root, 'step5-logs.json')
  let appConfig
  const startDesktop = desktop.startStep6Desktop
  mock.method(desktop, 'startStep6Desktop', options => {
    appConfig = options.appConfig
    return startDesktop(options)
  })
  const { startControlHost, certificateSigner, pilotTls } = require('../../../tools/desktop-cloud-preview/pilot-step4-control-host.cjs')
  const { createSaladEnrollmentInventory } = require('../../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
  certificates(root, openssl)
  const tls = pilotTls(root, readFileSync(join(root, 'ca.pem'), 'utf8'))

  async function start(pgBin, after, { sessionMs = 35 * 60_000 } = {}) {
    const runDir = join(root, randomUUID())
    mkdirSync(runDir)
    const group = 'slipupclipz-cloud-desktop-synthetic-step5-aabbcc'
    const groupId = randomUUID()
    const leaseId = randomUUID()
    const deadline = Date.now() + sessionMs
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
    appConfig = undefined
    const control = await startControlHost({ profile: 'step6', root: runDir, pgBin, pgPort,
      workerPort: 0, enrollmentPort: 0, desktopPort: 0, tls, target, binding,
      startupDeadline: deadline, syntheticPolicy: policy, watchdogPublicKey, armIsCurrent: async () => true,
      readInventory: createSaladEnrollmentInventory({ group, groupId, key }),
      readExecutionLogs: options => readLogItems(salad, options), signCertificate: certificateSigner({ root: runDir, openssl, tls }) })
    assert(appConfig, 'Step 6 database configuration was not captured')
    const audit = new Pool({ ...appConfig, max: 1 })
    after(async () => { try { await audit.end() } finally { await control.stop() } })
    const mediaDir = join(runDir, 'step6-media')
    const session = JSON.parse(readFileSync(join(mediaDir, 'desktop-session.json'), 'utf8'))

    async function enrollWorker() {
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
      return { workerCall, issued, workerKey }
    }
    async function assignWorker(key, worker, { consume = true } = {}) {
      const { workerCall, issued, workerKey } = worker ?? await enrollWorker()
      const start = performance.now()
      const assigned = await workerCall('assignment')
      assert.ok(performance.now() - start < 5000, 'assignment exceeded the host budget')
      assert.equal(assigned.status, 200)
      const assignment = assigned.value
      const { rows: [job] } = await audit.query('SELECT job_id,run_until FROM cloud_ai.jobs WHERE idempotency_key=$1', [key])
      assert.deepEqual(assignment, { ...fixture, jobId: job.job_id, executionId: assignment.executionId,
        generationId: binding.generationId, leaseId, text, refText,
        deadline: Math.min(binding.runDeadline, job.run_until.getTime()) })
      assert.ok(assignment.deadline <= binding.runDeadline)
      if (consume) {
        const response = await workerCall('reference/' + assignment.executionId)
        assert.equal(digest(response.value), fixture.referenceSha256)
      }
      control.observeSupervisor({ phase: 'ready' })
      return { workerCall, assignment, issued, workerKey }
    }

    return { control, audit, mediaDir, session, binding, logsFile, assignWorker, enrollWorker,
      group, instanceId, machineId, project, leaseId, deadline, appConfig, tls }
  }
  return { fakeCalls, start }
}

module.exports = { prepareLoopback, request, poll, wavFixture, executionLog, reference, text, refText }
