'use strict'

const assert = require('node:assert/strict')
const { createLoopbackTestCert } = require('./tls-test-certs.cjs')
const { test } = require('node:test')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { once, EventEmitter } = require('node:events')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createLogObservation, matchesLogPilot, mode, runningAnchorMode, step5Windows, step5Admission, tokenHash } =
  require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { step4Target, step5Target, manageGroup } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { supervise } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')

const epoch = 1_800_000_000_000
const group = 'slipupclipz-cloud-desktop-synthetic-step5-abcdef'
const [leaseId, groupId, generationId, instanceId] = Array.from({ length: 4 }, () => randomUUID())
const machineId = 'machine-one'
const fingerprint = '1'.repeat(64)
const image = 'ghcr.io/pilot-fixture/worker@sha256:' + '2'.repeat(64)
const iso = at => new Date(at).toISOString()
const hardCeiling = epoch + step5Windows.hardCeilingMs
const instance = { instance_id: instanceId, machine_id: machineId, state: 'running' }
const running = { instanceId, machineId }

function line(at, received = at, key = fingerprint) {
  return { time: iso(at), receive_time: iso(received), resource: { type: 'container', labels: {
    project_name: 'pilot-project', container_group_name: group, instance_id: instanceId, machine_id: machineId,
  } }, json_log: { v: 1, lease: leaseId, slipup_enrollment_key: key } }
}

test('Step 5 accepts inclusive S and A and rejects events or receipts outside the window', () => {
  const start = epoch
  const cutoff = epoch + 300_000
  let elapsed = 0
  const observe = () => createLogObservation({ group, leaseId, start, startupDeadline: cutoff,
    monotonic: () => elapsed, windowMode: runningAnchorMode })
  for (const event of [line(start), line(cutoff, cutoff), line(start, cutoff), line(start, start - 1_121)]) {
    const read = observe()
    assert.equal(read([event, event], running), null)
    elapsed += 30_000
    assert.equal(read([event], running), fingerprint)
    assert.equal(read([event, line(start + 1)], running), fingerprint)
    assert.throws(() => read([event, line(start + 1, start + 1, '2'.repeat(64))], running), /denied/)
  }
  for (const event of [line(start, start - 5_001), line(start - 1), line(cutoff + 1), line(start, cutoff + 1),
    { ...line(start, cutoff), receive_time: iso(cutoff).replace('.000', '.000000001') }]) {
    assert.throws(() => observe()([event], running), /denied/)
  }
})

const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'test-id', TUNNEL_SERVICE_TOKEN_SECRET: 'test-secret' }
async function parameters() {
  return { group, leaseId, preparedAt: epoch, admissionExpiresAt: epoch + step5Windows.admissionMs,
    startupDeadline: epoch + step5Windows.workerCeilingMs,
    caPem: createLoopbackTestCert().caPem,
    enrollHost: 'test-enroll.slipupclipz.com', workerHost: 'test-worker.slipupclipz.com' }
}

test('Step 5 pins the explicit job-loop command and Step 4 pins enrollment only', async () => {
  const params = await parameters()
  const hashes = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenHash(value)]))
  const step4 = step4Target(params, hashes, groupId)
  const step5 = step5Target(params, hashes, groupId, image)
  const shell = '/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py'
  assert.deepEqual(step4.command, ['/bin/sh', '-c', shell + '; exec sleep 900'])
  assert.deepEqual(step5.command, ['/bin/sh', '-c', shell + ' --step5; exec sleep 900'])

  for (const [target, other] of [[step5, step4], [step4, step5]]) {
    const record = { id: groupId, name: group, organization_name: target.organization, project_name: target.project,
      replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
      startup_probe: target.startup_probe, readiness_probe: target.readiness_probe, liveness_probe: target.liveness_probe,
      container: { image: target.image, command: target.command, image_caching: true,
        environment_variables: { ...target.environment, ...tokens },
        resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass] } } }
    assert.equal(matchesLogPilot(record, target, leaseId), true)
    record.container.command = other.command
    assert.equal(matchesLogPilot(record, target, leaseId), false)
  }
})

test('Step 5 expires Create and Run admission at the same boundary and pins the worker ceiling', async () => {
  const params = await parameters()
  assert.equal(step5Windows.hardCeilingMs, 35 * 60_000)
  assert.ok(step5Windows.workerCeilingMs > step5Windows.admissionMs + step5Windows.hardCeilingMs)
  const end = params.admissionExpiresAt
  assert.deepEqual(step5Admission(params, end - 1), { admittedAt: end - 1, deadline: end - 1 + step5Windows.hardCeilingMs })
  assert.throws(() => step5Admission(params, end), /denied/)
  assert.throws(() => step5Admission({ ...params, startupDeadline: params.startupDeadline + 1 }, epoch), /denied/)
  await assert.rejects(manageGroup({ action: 'create', profile: 'step5', group, params, tokens, step5ImageOverride: image,
    now: () => end, key: 'test', reader: { username: 'test', password: 'test' },
    base: 'http://127.0.0.1:1', allowTestLoopback: true }), /log_attestation_denied/)
})

async function rehearse(t, { pull, drift = snapshot => snapshot, step = ms => ms, verified = () => false, expireEarly = false, lastDenialReason, logs = () => [line(epoch + pull - 4000)] } = {}) {
  const params = await parameters()
  const target = { ...step5Target(params, Object.fromEntries(Object.entries(tokens)
    .map(([key, value]) => [key, tokenHash(value)])), groupId, image), hourlyMicros: 100_000 }
  const syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
    fixtures: [{ owner: 'pilot_' + fingerprint, referenceSha256: fingerprint, promptDigest: fingerprint }] })
  const keys = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const calls = []
  let elapsed = 0
  let started = false
  let deleted = false
  let window
  const output = []
  const server = createServer((req, res) => {
    let payload
    const suffix = req.url.split('/').at(-1)
    const send = (status, body) => res.writeHead(status).end(body && JSON.stringify(body))
    if (req.method === 'DELETE') { deleted = true; return send(202) }
    if (suffix === 'start' || suffix === 'stop') {
      calls.push([suffix, elapsed])
      started = suffix === 'start'
      return send(202)
    }
    const isRunning = started && elapsed >= pull
    if (suffix === 'instances') payload = { instances: isRunning ? drift([instance], elapsed) : [] }
    else if (suffix === 'log-entries') {
      const items = logs(elapsed)
      if (items === null) return send(503)
      payload = { items }
    }
    else if (deleted) return send(404)
    else payload = { name: group, id: groupId, organization_name: 'pilot-org', project_name: 'pilot-project',
      replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
      startup_probe: target.startup_probe, readiness_probe: target.readiness_probe, liveness_probe: target.liveness_probe,
      create_time: iso(epoch - 60_000), container: { image, command: target.command, image_caching: true,
        environment_variables: { ...target.environment, ...tokens }, resources: {
          cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass],
        } },
      current_state: { status: isRunning ? 'running' : started ? 'pending' : 'stopped', instance_status_counts: {
        allocating_count: 0, creating_count: 0, running_count: isRunning ? 1 : 0, stopping_count: 0,
      } } }
    send(200, payload)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const outDir = await mkdtemp(join(tmpdir(), 'salad-step5-offline-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const logAttestation = { target, generationId, startupDeadline: hardCeiling, deadline: hardCeiling,
    setupDeadline: epoch + step5Windows.setupMs, workerCeiling: params.startupDeadline, step5ImageOverride: image,
    syntheticOnly: true, syntheticPolicy, approvalTimeoutMs: 120_000,
    prompt: async () => fingerprint.slice(0, 16),
    prepareGeneration: async () => {},
    lastDenialReason,
    verifiedResult: binding => verified(epoch + elapsed, window) && binding.instanceId === running.instanceId &&
      binding.machineId === running.machineId && binding.runDeadline === window.runDeadline,
    authority: { async claimOneShotStart() { calls.push(['claim', elapsed]); return true },
      async supervisionIsCurrent() { return true } },
    controller: {
      async reserve() { assert.fail('legacy reservation') },
      async reserveRunningAnchor() { return true },
      async latchRunningAnchor(binding, sight) {
        assert.equal(window, undefined)
        assert.equal(binding.deadline, hardCeiling)
        assert.deepEqual(sight, { start: epoch, at: epoch + elapsed, monotonicAt: elapsed, ...running })
        calls.push(['latch', elapsed])
        const attestationCutoff = Math.min(hardCeiling, sight.at + step5Windows.attestationMs)
        window = { attestationCutoff, runDeadline: Math.floor(Math.min(hardCeiling,
          attestationCutoff + step5Windows.runTailMs) / 1000) * 1000 }
        return window
      },
      async approve({ binding, keySha256 }) {
        assert.equal(keySha256, fingerprint)
        assert.equal(binding.attestationCutoff, window.attestationCutoff)
        calls.push(['approve', elapsed])
        return true
      },
      async enrollmentState() {
        return { status: 'consumed', certificateExists: true, certificateRevoked: false,
          certificateExpiresAt: window.runDeadline - (expireEarly ? 60_000 : 0) }
      },
      async close(binding, compromised) {
        assert.equal(binding.deadline, hardCeiling)
        calls.push(['close', elapsed, compromised])
        return { workerGeneration: null }
      },
    },
  }
  const exit = await supervise({ action: 'run', profile: 'step5', group, groupId, leaseId,
    maxMinutes: step5Windows.hardCeilingMs / 60_000, ...keys, key: 'test', outDir, enrollmentMode: mode, logAttestation,
    base: 'http://127.0.0.1:' + server.address().port, allowTestLoopback: true, events: new EventEmitter(),
    now: () => epoch + elapsed, monotonic: () => elapsed,
    wait: async ms => { elapsed += started ? step(ms, elapsed) : ms }, output: line => output.push(line) })
  assert.equal(calls.filter(([call]) => call === 'start').length, 1, output.join('\n'))
  assert.equal(calls.filter(([call]) => call === 'stop').length, 1, output.join('\n'))
  const evidence = JSON.parse(await readFile(join(outDir, 'evidence.json'), 'utf8'))
  const receipt = JSON.parse(await readFile(join(outDir, 'receipt.json'), 'utf8'))
  assert.equal(receipt.target.deadline, hardCeiling)
  return { exit, calls, evidence, window, output }
}

test('Step 5 starts its window after a long pull and accepts a pre-R event after S', async t => {
  const pull = 17 * 60_000
  const run = await rehearse(t, { pull })
  assert.equal(run.exit, 1, run.output.join('\n'))
  assert.equal(run.evidence.reason, 'no-verified-result')
  assert.deepEqual(run.calls.find(([call]) => call === 'latch'), ['latch', pull])
  assert.deepEqual(run.calls.find(([call]) => call === 'approve'), ['approve', pull + 30_000])
  assert.ok(run.output.some(line => line.startsWith('  approval time available: 120 s ')))
  assert.equal(run.evidence.endedAt, run.window.runDeadline)
})

test('Step 5 passes with the committed result signal for the bound job', async t => {
  const run = await rehearse(t, { pull: 60_000, verified: () => true })
  assert.equal(run.exit, 0, run.output.join('\n'))
  assert.equal(run.evidence.reason, 'verified-result')
  assert.ok(run.evidence.endedAt < run.window.runDeadline)
})

test('Step 5 picks up a committed result between the final poll and D', async t => {
  const run = await rehearse(t, { pull: 60_000, verified: (at, window) => at >= window.runDeadline - 1 })
  assert.equal(run.exit, 0, run.output.join('\n'))
  assert.equal(run.evidence.endedAt, run.window.runDeadline)
})

test('Step 5 credential expiry without a result is a non-compromise failure', async t => {
  const run = await rehearse(t, { pull: 60_000, expireEarly: true, lastDenialReason: () => 'exit_receive_late' })
  assert.equal(run.exit, 1)
  assert.equal(run.evidence.reason, 'no-verified-result')
  assert.ok(run.output.includes('FAIL SALAD_STEP5 stage=no-verified-result http=0 reason=exit_receive_late'))
  assert.equal(run.calls.find(([call]) => call === 'close')[2], false)
})

test('Step 5 retires at H when inventory never reaches Running', async t => {
  const run = await rehearse(t, { pull: Infinity })
  assert.equal(run.exit, 1)
  assert.equal(run.evidence.reason, 'deadline')
  assert.equal(run.evidence.endedAt, hardCeiling)
  assert.equal(run.window, undefined)
})

test('Step 5 latches Running just before H and grants no extra time', async t => {
  const last = step5Windows.hardCeilingMs - 1_000
  const run = await rehearse(t, { pull: last, step: (ms, at) => at < last ? Math.min(ms, last - at) : ms })
  assert.equal(run.exit, 1)
  assert.equal(run.window.attestationCutoff, hardCeiling)
  assert.equal(run.window.runDeadline, hardCeiling)
  assert.equal(run.evidence.endedAt, hardCeiling)
  assert.equal(run.calls.some(([call]) => call === 'approve'), false)
})

for (const [name, replacement] of [
  ['instance change', [{ ...instance, instance_id: randomUUID() }]],
  ['machine change', [{ ...instance, machine_id: 'machine-two' }]],
  ['disappearance', []],
  ['second instance', [instance, { ...instance, instance_id: randomUUID() }]],
]) {
  test('Step 5 retires for attestation drift after ' + name, async t => {
    const pull = 60_000
    const run = await rehearse(t, { pull, drift: (instances, at) => at > pull ? replacement : instances })
    assert.equal(run.exit, 1)
    assert.equal(run.evidence.reason, 'attestation-drift')
    assert.deepEqual(run.calls.find(([call]) => call === 'close'), ['close', pull + 15_000, true])
  })
}

for (const [reason, logs, compromised] of [
  ['attestation-evidence-invalid', () => [line(epoch - 1)], false],
  ['attestation-drift', at => [line(at > 90_000 ? epoch - 1 : epoch + 56_000)], true],
  ['poll', () => null, true],
]) {
  test('Step 5 reports ' + reason + ' for log polling failure', async t => {
    const run = await rehearse(t, { pull: 60_000, logs })
    assert.equal(run.exit, 1)
    assert.equal(run.evidence.reason, reason)
    assert.ok(run.output.some(line => line.includes('stage=' + reason + ' ')))
    assert.equal(run.output.includes('ALERT ATTESTATION_COMPROMISED cause=log_drift'), compromised)
    assert.equal(run.evidence.firstDriftCause, 'log_drift')
    assert.equal(run.calls.find(([call]) => call === 'close')[2], compromised)
  })
}
