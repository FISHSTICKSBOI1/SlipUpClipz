'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash, generateKeyPairSync } = require('node:crypto')
const { createServer } = require('node:http')
const { EventEmitter, once } = require('node:events')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { supervise, createSaladEnrollmentInventory } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { approvedGroup } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { createPilotEnrollment, createPilotEnrollmentKey } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const { mode, matchesLogPilot, createLogObservation, readLogItems } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const groupId = id(1)
const leaseId = id(2)
const instanceId = id(3)
const generationId = id(4)
const attestationId = id(5)
const machineId = 'fixture-machine'
const group = 'slipupclipz-cloud-desktop-synthetic-test'
const key = 'loopback-fixture-key'
const epoch = Date.parse('2026-01-01T00:01:00Z')
const startupDeadline = epoch + 100_000
const deadline = epoch + 300_000
const fingerprint = 'a'.repeat(64)
const iso = ms => new Date(ms).toISOString()
// Request windows use Salad's documented YYYY-MM-DDTHH:MM:SSZ (whole seconds, no fraction).
const saladIso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
const target = { ...approvedGroup('step3'), id: groupId, organization: 'slipupclipz', project: 'default',
  group, hourlyMicros: 100_000 }
const binding = { organization: target.organization, project: target.project, groupId, leaseId, instanceId, generationId, deadline }
const policy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
  fixtures: [{ owner: 'pilot_' + fingerprint, referenceSha256: fingerprint, promptDigest: fingerprint }] })
const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const labels = { project_name: 'default', container_group_name: group, instance_id: instanceId, machine_id: machineId }
const instance = { id: instanceId, machine_id: machineId, state: 'running' }
const line = (changes = {}) => ({
  resource: { type: 'container', labels }, time: iso(epoch), receive_time: iso(epoch + 1000),
  json_log: { slipup_enrollment_key: fingerprint, lease: leaseId, v: 1 }, ...changes,
})

function record(running) {
  return { name: group, id: groupId, organization_name: 'slipupclipz', project_name: 'default', replicas: 1,
    priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
    create_time: iso(epoch - 90_000),
    startup_probe: target.startup_probe, readiness_probe: target.readiness_probe, liveness_probe: target.liveness_probe,
    container: { image: target.image, command: target.command, image_caching: true,
      environment_variables: { SLIPUP_PILOT_LEASE: leaseId },
      resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass] } },
    current_state: { status: running ? 'running' : 'stopped', instance_status_counts: {
      allocating_count: 0, creating_count: 0, running_count: Number(running), stopping_count: 0,
    } } }
}

test('the Step 4 image cannot use the Step 3 lease-only attestation environment', () => {
  const snapshot = record(false)
  assert.equal(matchesLogPilot(snapshot, target, leaseId), true)
  snapshot.container.environment_variables.EXTRA = 'fixture'
  assert.equal(matchesLogPilot(snapshot, target, leaseId), false)
  delete snapshot.container.environment_variables.EXTRA
  const step4 = { ...target, ...approvedGroup('step4') }
  for (const name of ['startup_probe', 'readiness_probe', 'liveness_probe']) snapshot[name] = step4[name]
  Object.assign(snapshot.container, { image: step4.image, command: step4.command })
  assert.equal(matchesLogPilot(snapshot, step4, leaseId), false)
})

async function fixture(t, options = {}) {
  const events = new EventEmitter()
  const outDir = await mkdtemp(join(tmpdir(), 'salad-log-attestation-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const state = { at: 0, calls: [], output: [], running: false, deleted: false, approved: false, closed: false }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.headers['salad-api-key'] !== key) { res.writeHead(403).end(); return }
    const action = req.url.split('/').at(-1)
    state.calls.push([action, state.at])
    let status = 200
    let payload
    if (req.method === 'DELETE') {
      state.deleted = true
      status = 202
    } else if (action === 'start' || action === 'stop') {
      state.running = action === 'start'
      status = 202
    } else if (action === 'instances') {
      payload = { instances: state.running ? options.instances?.(state) ?? [instance] : [] }
    } else if (action === 'log-entries') {
      const request = JSON.parse(Buffer.concat(chunks))
      assert.match(request.query, /resource.type = "container"/)
      assert.match(request.query, new RegExp(group))
      assert.equal(request.start_time, saladIso(epoch - 90_000))
      payload = { items: options.logs?.(state) ?? [line()] }
    } else if (state.deleted) status = 404
    else payload = record(state.running)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const config = {
    syntheticOnly: true, syntheticPolicy: policy, target, generationId, startupDeadline, deadline,
    prompt: options.prompt ?? (async () => fingerprint.slice(0, 16)),
    approvalTimeoutMs: options.approvalTimeoutMs,
    authority: { claimOneShotStart: async () => true, supervisionIsCurrent: async () => true },
    prepareGeneration: async () => { state.calls.push(['generation', state.at]) },
    controller: {
      async reserve() { state.calls.push(['reserve', state.at]); return true },
      async approve({ binding: accepted, keySha256 }) {
        assert.deepEqual(accepted, { ...binding, machineId })
        assert.equal(keySha256, fingerprint)
        if (state.closed) return false
        state.calls.push(['approve', state.at])
        state.approved = true
        return true
      },
      async enrollmentState() {
        return { status: 'consumed', issued: true, expiresAt: epoch + state.at + 60_000 }
      },
      async close(_binding, compromised) {
        state.calls.push(['revoke', state.at, compromised])
        state.closed = true
        return { workerGeneration: state.approved ? generationId : null }
      },
    },
  }
  const connection = { key, base: 'http://127.0.0.1:' + server.address().port, allowTestLoopback: true }
  const run = input => supervise({ action: 'run', group, groupId, leaseId, maxMinutes: 5, ...keys, ...connection, outDir, events,
    enrollmentMode: mode, logAttestation: config, now: () => epoch + state.at, monotonic: () => state.at,
    wait: async ms => { state.at += ms }, output: value => state.output.push(value), ...input })
  return { state, events, run, config, outDir, connection,
    read: async name => JSON.parse(await readFile(join(outDir, name + '.json'))) }
}

test('operator confirms the complete running-instance binding, then monitoring continues until retirement', async t => {
  const f = await fixture(t, { logs: () => [line(), line()] })
  assert.equal(await f.run(), 0)
  assert.equal(f.state.calls.find(([call]) => call === 'approve')[1], 30_000)
  assert.deepEqual(f.state.calls.filter(([call]) => call === 'log-entries').slice(0, 4).map(([, at]) => at),
    [0, 30_000, 30_000, 60_000])
  assert.ok(f.state.output.includes(`ENROLLMENT_APPROVAL group=${group} instance_id=${instanceId} machine_id=${machineId} lease=${leaseId} fingerprint=${fingerprint}`))
  assert.equal((await f.read('receipt')).evidence.workerGeneration, generationId)
  assert.ok(f.state.deleted)
})

test('late conflicting line revokes an issued generation before provider Stop', async t => {
  const f = await fixture(t, { logs: state => state.at < 60_000 ? [line()] : [
    line(), line({ time: iso(epoch + 1001), receive_time: iso(epoch + 60_000),
      json_log: { ...line().json_log, slipup_enrollment_key: 'b'.repeat(64) } }),
  ] })
  assert.equal(await f.run(), 1)
  assert.equal(f.state.approved, true)
  assert.deepEqual(f.state.calls.find(([call]) => call === 'revoke'), ['revoke', 60_000, true])
  assert.ok(f.state.calls.findIndex(([call]) => call === 'revoke') < f.state.calls.findIndex(([call]) => call === 'stop'))
  assert.ok(f.state.deleted)
})

for (const failure of ['timeout', 'revocation failure']) {
  test(`post-issuance monitoring ${failure} triggers compromise and retirement`, { timeout: 15_000 }, async t => {
    const f = await fixture(t)
    const controller = f.config.controller
    const enrollmentState = controller.enrollmentState
    let reads = 0
    let monitoringSignal
    controller.enrollmentState = async (binding, { signal }) => {
      if (++reads === 1) return enrollmentState(binding)
      monitoringSignal = signal
      if (failure === 'timeout') return new Promise(() => {})
      throw Error('monitor failed')
    }
    if (failure === 'revocation failure') {
      controller.close = async (_binding, compromised) => {
        f.state.calls.push(['revoke', f.state.at, compromised])
        throw Error('revoke failed')
      }
    }
    assert.equal(await f.run(), 1)
    assert.equal(monitoringSignal.aborted, failure === 'timeout')
    const revoke = f.state.calls.findIndex(([call]) => call === 'revoke')
    assert.equal(f.state.calls[revoke][2], true)
    assert.ok(revoke < f.state.calls.findIndex(([call]) => call === 'stop'))
    assert.ok(f.state.output.includes('ALERT ATTESTATION_COMPROMISED'))
    assert.equal(f.state.output.includes('ALERT REVOCATION_UNCONFIRMED'), failure === 'revocation failure')
    if (failure === 'revocation failure') assert.ok(f.state.output.some(line => line.startsWith('MANUAL FALLBACK:')))
    assert.ok(f.state.deleted)
  })
}

for (const [name, options, reason] of [
  ['missing by startup deadline', { logs: () => [] }, 'startup-deadline'],
  ['multiple running instances', { instances: () => [instance, { ...instance, id: id(9) }] }, 'poll'],
  ['machine drift', { instances: s => [s.at ? { ...instance, machine_id: 'different' } : instance] }, 'poll'],
  ['operator mismatch', { prompt: async () => fingerprint.slice(0, 15) }, 'operator-approval'],
  ['operator timeout', { prompt: async () => new Promise(() => {}), approvalTimeoutMs: 5 }, 'operator-approval'],
]) {
  test(name + ' aborts and retires without a permit', async t => {
    const f = await fixture(t, options)
    assert.equal(await f.run(), 1)
    assert.equal(f.state.approved, false)
    assert.ok(f.state.deleted)
    assert.equal((await f.read('evidence')).reason, reason)
  })
}

test('shutdown aborts a pending operator prompt and retires', async t => {
  const f = await fixture(t, { prompt: async () => {
    f.events.emit('SIGTERM')
    return new Promise(() => {})
  } })
  assert.equal(await f.run(), 1)
  assert.equal(f.state.approved, false)
  assert.equal((await f.read('evidence')).reason, 'SIGTERM')
  assert.ok(f.state.deleted)
})

test('independent emergency-stop fences the lease while the operator prompt is pending', async t => {
  const emergencyDir = await mkdtemp(join(tmpdir(), 'salad-log-emergency-'))
  t.after(() => rm(emergencyDir, { recursive: true, force: true }))
  const f = await fixture(t, { prompt: async () => {
    assert.equal(await f.run({ action: 'emergency-stop', outDir: emergencyDir, events: new EventEmitter() }), 0)
    return fingerprint.slice(0, 16)
  } })
  assert.equal(await f.run(), 1)
  assert.equal(f.state.approved, false)
  assert.ok(f.state.deleted)
})

test('supervisor requires explicit synthetic mode and the branded policy before using Salad', async t => {
  const f = await fixture(t)
  assert.equal(await f.run({ enrollmentMode: undefined }), 1)
  assert.equal(await f.run({ enrollmentMode: ['imds', mode] }), 1)
  assert.equal(await f.run({ logAttestation: { ...f.config, syntheticPolicy: {} } }), 1)
  assert.deepEqual(f.state.calls, [])
})

test('strict event shape and trusted labels reject replay, duplicate events, and forged log payloads', () => {
  for (const invalid of [
    line({ json_log: { ...line().json_log, lease: id(9) } }),
    line({ resource: { type: 'container', labels: { ...labels, instance_id: id(9) } } }),
    line({ resource: { type: 'container', labels: { ...labels, machine_id: 'different' } } }),
    line({ json_log: { ...line().json_log, ...labels } }),
    line({ json_log: undefined, text_log: JSON.stringify(line().json_log) }),
    line({ json_log: { ...line().json_log, slipup_enrollment_key: fingerprint.toUpperCase() } }),
    line({ time: iso(epoch - 1) }),
    line({ time: iso(startupDeadline + 1), receive_time: iso(startupDeadline + 1000) }),
    line({ time: iso(startupDeadline).replace('Z', '001Z'), receive_time: iso(startupDeadline + 1000) }),
  ]) {
    const observe = createLogObservation({ group, leaseId, start: epoch, startupDeadline, monotonic: () => 0 })
    assert.throws(() => observe([invalid], { instanceId, machineId }), /log_attestation_denied/)
  }
  let time = 0
  const observe = createLogObservation({ group, leaseId, start: epoch, startupDeadline, monotonic: () => time })
  const bound = { instanceId, machineId }
  const otherGroup = line({ resource: { type: 'container', labels: { ...labels, container_group_name: 'spoof' } } })
  const wrongType = line({ resource: { type: 'other', labels } })
  assert.equal(observe([otherGroup, wrongType], bound), null)
  assert.equal(observe([line(), line()], bound), null)
  time = 29_999
  assert.equal(observe([line()], bound), null)
  time++
  assert.equal(observe([line()], bound), fingerprint)
  assert.throws(() => observe([line(), line({ receive_time: iso(epoch + 1001) })], bound), /log_attestation_denied/)
  assert.throws(() => observe([], bound), /log_attestation_denied/)
})

test('saturated log queries split with overlap and refuse incomplete dense windows', async () => {
  const calls = []
  const result = await readLogItems(async (_method, _path, _status, query) => {
    calls.push(query)
    return { items: calls.length === 1 ? new Array(100).fill(line()) : [line()] }
  }, { group, from: epoch - 60_000, end: epoch + 1000 })
  assert.equal(calls.length, 3)
  assert.equal(result.length, 102)
  assert.ok(Date.parse(calls[2].end_time) > Date.parse(calls[1].start_time))
  await assert.rejects(readLogItems(async () => ({ items: new Array(100).fill(line()) }),
    { group, from: epoch - 60_000, end: epoch + 1000 }), /log_attestation_denied/)
})

test('enrollment uses the trusted key and live Salad machine, and bounds the credential to the run', async t => {
  const worker = createPilotEnrollmentKey()
  const wrongWorker = createPilotEnrollmentKey()
  const keySha256 = createHash('sha256').update(Buffer.from(worker.publicKey, 'base64url')).digest('hex')
  const nonce = 'b'.repeat(64)
  let now = epoch + 30_000
  let inventory = [instance]
  let consumed = 0
  const f = await fixture(t, { instances: () => inventory })
  f.state.running = true
  const ports = { binding, now: () => now, enrollmentMode: mode, logAttestation: {
    syntheticOnly: true, syntheticPolicy: policy, target,
    async readAttestation() {
      return { attestationId, binding: { ...binding, machineId }, keySha256,
        issuedAt: epoch + 30_000, expiresAt: epoch + 90_000 }
    },
    readInventory: createSaladEnrollmentInventory({ ...f.connection, group, groupId }),
  }, async consume() { consumed++; return true }, async issue({ expiresAt }) { return { expiresAt } } }
  const enroll = createPilotEnrollment(ports)
  const prove = (key = worker, evidence = attestationId) => key.prove({ binding, nonce, evidence })
  const denied = { code: 'pilot_enrollment_denied' }
  await assert.rejects(enroll(prove(wrongWorker)), denied)
  await assert.rejects(enroll(prove(worker, id(9))), denied)
  inventory = [{ ...instance, machine_id: 'wrong' }]
  await assert.rejects(enroll(prove()), denied)
  assert.equal(consumed, 0)
  inventory = [instance]
  assert.deepEqual(await enroll(prove()), { expiresAt: deadline })
  now = epoch + 90_000
  await assert.rejects(enroll(prove()), denied)
  assert.equal(consumed, 1)
  const bad = { code: 'pilot_enrollment_configuration' }
  assert.throws(() => createPilotEnrollment({ ...ports, logAttestation: undefined }), bad)
  assert.throws(() => createPilotEnrollment({ ...ports, verifyIdentity: async () => null }), bad)
  assert.throws(() => createPilotEnrollment({ ...ports, enrollmentMode: ['imds', mode] }), bad)
  assert.throws(() => createPilotEnrollment({ ...ports, enrollmentMode: 'imds' }), bad)
  assert.throws(() => createPilotEnrollment({ ...ports, fallback: 'imds' }), bad)
  now = epoch + 30_000
  const imds = createPilotEnrollment({ ...ports, enrollmentMode: undefined, logAttestation: undefined,
    async verifyIdentity() { throw Error('IMDS unavailable') }, async verifyInventory() { assert.fail('must fail closed') },
  })
  await assert.rejects(imds(prove()), denied)
  assert.equal(consumed, 1)
})
