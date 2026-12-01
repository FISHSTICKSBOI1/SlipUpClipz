'use strict'

const assert = require('node:assert/strict')
const { createLoopbackTestCert } = require('./tls-test-certs.cjs')
const { test } = require('node:test')
const { createHash, generateKeyPairSync } = require('node:crypto')
const { createServer } = require('node:http')
const { EventEmitter, once } = require('node:events')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { supervise, createSaladEnrollmentInventory } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { approvedGroup, step4Target } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { createPilotEnrollment, createPilotEnrollmentKey } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const { createPilotEnrollmentRoute } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment-route.cjs')
const { mode, matchesLogPilot, createLogObservation, readLogItems, tokenHash } =
  require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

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
const target = { ...approvedGroup('step3'), id: groupId, organization: 'pilot-org', project: 'pilot-project',
  group, hourlyMicros: 100_000 }
const binding = { organization: target.organization, project: target.project, groupId, leaseId, instanceId, generationId, deadline }
const policy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
  fixtures: [{ owner: 'pilot_' + fingerprint, referenceSha256: fingerprint, promptDigest: fingerprint }] })
const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const labels = { project_name: 'pilot-project', container_group_name: group, instance_id: instanceId, machine_id: machineId }
const instance = { id: instanceId, machine_id: machineId, state: 'running' }
const line = (changes = {}) => ({
  resource: { type: 'container', labels }, time: iso(epoch), receive_time: iso(epoch + 1000),
  json_log: { slipup_enrollment_key: fingerprint, lease: leaseId, v: 1 }, ...changes,
})

function record(running, targetProfile = target, environment = { SLIPUP_PILOT_LEASE: leaseId }) {
  return { name: group, id: groupId, organization_name: 'pilot-org', project_name: 'pilot-project', replicas: 1,
    priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
    create_time: iso(epoch - 90_000),
    startup_probe: targetProfile.startup_probe, readiness_probe: targetProfile.readiness_probe, liveness_probe: targetProfile.liveness_probe,
    container: { image: targetProfile.image, command: targetProfile.command, image_caching: true,
      environment_variables: environment,
      resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [targetProfile.gpuClass] } },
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
  const profile = options.profile ?? 'step3'
  const startupEnd = options.startupDeadline ?? startupDeadline
  let targetProfile = target
  let syntheticPolicy = policy
  let environment
  let challengeRoute
  const challengePath = '/internal/cloud-ai/pilot/enrollment/challenge'
  const state = { at: 0, wallOffset: 0, calls: [], output: [], running: false, deleted: false, approved: false, closed: false }
  const now = () => epoch + state.at + state.wallOffset
  if (profile === 'step4') {
    const { caPem } = createLoopbackTestCert()
    const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'test-tunnel-token-ID', TUNNEL_SERVICE_TOKEN_SECRET: 'test-tunnel-token-secret' }
    const hashes = Object.fromEntries(Object.entries(tokens).map(([name, value]) => [name, tokenHash(value)]))
    targetProfile = { ...step4Target({ group, leaseId, startupDeadline: startupEnd, caPem,
      enrollHost: 'pilot-enroll.slipupclipz.com', workerHost: 'pilot-worker.slipupclipz.com' }, hashes, groupId),
    hourlyMicros: target.hourlyMicros }
    environment = { ...targetProfile.environment, ...tokens }
    syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target: targetProfile,
      fixtures: [{ owner: 'pilot_' + fingerprint, referenceSha256: fingerprint, promptDigest: fingerprint }] })
    const unused = async () => assert.fail('unexpected enrollment operation')
    challengeRoute = createPilotEnrollmentRoute({ binding, target: targetProfile, syntheticPolicy, syntheticOnly: true,
      now, readInventory: unused, consume: unused, signCertificate: unused,
      workers: { enroll: unused }, secretRef: 'fixture',
      reader: { readAttestation: unused, async releaseChallenge() {
        return state.approved && !state.closed ? { evidence: attestationId, nonce: fingerprint } : null
      } },
    })
  }
  const outDir = await mkdtemp(join(tmpdir(), 'salad-log-attestation-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const server = createServer(async (req, res) => {
    if (challengeRoute && req.url === challengePath) return challengeRoute(req, res)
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
    else if (state.running && options.inventoryError?.(state)) status = 503
    else payload = record(state.running, targetProfile, environment)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const config = {
    syntheticOnly: true, syntheticPolicy, target: targetProfile, generationId, startupDeadline: startupEnd, deadline,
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
        return await options.enrollmentState?.(state) ?? {
          status: 'consumed', expiresAt: epoch + 90_000,
          certificateExists: true, certificateExpiresAt: deadline, certificateRevoked: false,
        }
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
    profile, enrollmentMode: mode, logAttestation: config, now, monotonic: () => state.at,
    wait: async ms => { state.at += ms }, output: value => state.output.push(value), ...input })
  return { state, events, run, config, outDir, connection,
    challenge: async () => fetch(connection.base + challengePath, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publicKey: createPilotEnrollmentKey().publicKey }) }),
    read: async name => JSON.parse(await readFile(join(outDir, name + '.json'))) }
}

test('Step 3 keeps its 30 second approval cap', async t => {
  const f = await fixture(t, { approvalTimeoutMs: 30_001 })
  assert.equal(await f.run(), 1)
  assert.deepEqual(f.state.calls, [])
})

test('Step 4 accepts approval after 45 seconds and rechecks inventory and logs before enabling enrollment', async t => {
  const f = await fixture(t, { profile: 'step4', startupDeadline: epoch + 200_000, approvalTimeoutMs: 120_000,
    prompt: async () => {
      assert.equal((await f.challenge()).status, 403)
      f.state.at += 45_000
      return fingerprint.slice(0, 16)
    },
    enrollmentState: async () => assert.equal((await f.challenge()).status, 200),
  })
  assert.equal(await f.run(), 0)
  assert.deepEqual(f.state.calls.filter(([, at]) => at === 75_000).slice(0, 5).map(([call]) => call),
    ['generation', group, 'instances', 'log-entries', 'approve'])
  assert.ok(f.state.output.some(line => line.startsWith('  approval time available: 120 s ')))
})

for (const [startupMs, budgetMs] of [[200_000, 120_000], [70_000, 25_000]]) {
  test(`Step 4 rejects an answer at the ${budgetMs} ms monotonic cutoff`, async t => {
    const f = await fixture(t, { profile: 'step4', startupDeadline: epoch + startupMs, approvalTimeoutMs: 120_000,
      prompt: async () => {
        f.state.at += budgetMs
        return fingerprint.slice(0, 16)
      },
    })
    assert.equal(await f.run(), 1)
    assert.equal((await f.read('evidence')).reason, 'operator-approval')
    assert.ok(f.state.output.some(line => line.startsWith(`  approval time available: ${budgetMs / 1000} s `)))
    assert.ok(!f.state.calls.some(([call]) => ['generation', 'approve'].includes(call)))
  })

  test(`Step 4 aborts an unanswered prompt after the ${budgetMs} ms budget`, async t => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const expiry = new AbortController()
    let scheduled
    t.mock.method(AbortSignal, 'timeout', ms => {
      if (ms !== budgetMs) return timeout(ms)
      scheduled = ms
      return expiry.signal
    })
    const f = await fixture(t, { profile: 'step4', startupDeadline: epoch + startupMs, approvalTimeoutMs: 120_000,
      prompt: async () => {
        queueMicrotask(() => expiry.abort())
        return new Promise(() => {})
      },
    })
    assert.equal(await f.run(), 1)
    assert.equal(scheduled, budgetMs)
    assert.equal((await f.read('evidence')).reason, 'operator-approval')
    assert.ok(!f.state.calls.some(([call]) => ['generation', 'approve'].includes(call)))
  })
}

for (const [name, options, reason] of [
  ['machine drift', { instances: s => [s.at > 30_000 ? { ...instance, machine_id: 'different' } : instance] }, 'attestation-drift'],
  ['second fingerprint', { logs: s => s.at <= 30_000 ? [line()] : [line(),
    line({ json_log: { ...line().json_log, slipup_enrollment_key: 'b'.repeat(64) } })] }, 'attestation-drift'],
  ['missing original event', { logs: s => s.at <= 30_000 ? [line()] : [] }, 'attestation-drift'],
  ['stale event', { logs: s => s.at <= 30_000 ? [line()] : [line({ time: iso(epoch - 1) })] }, 'attestation-drift'],
  ['expired startup', {}, 'operator-approval'],
  ['incorrect fingerprint', {}, 'operator-approval'],
  ['insufficient startup', { startupDeadline: epoch + 45_000 }, 'operator-approval'],
]) {
  test(`Step 4 retires without approval or a challenge after ${name}`, async t => {
    let prompts = 0
    const f = await fixture(t, { profile: 'step4', approvalTimeoutMs: 120_000, ...options,
      prompt: async () => {
        prompts++
        f.state.at = 45_000
        if (name === 'expired startup') f.state.wallOffset = startupDeadline - epoch - f.state.at
        return name === 'incorrect fingerprint' ? 'b'.repeat(16) : fingerprint.slice(0, 16)
      },
    })
    assert.equal(await f.run(), 1)
    assert.equal((await f.read('evidence')).reason, reason)
    assert.equal(prompts, name === 'insufficient startup' ? 0 : 1)
    assert.equal(f.state.approved, false)
    assert.equal(f.state.calls.some(([call]) => call === 'generation'), reason === 'attestation-drift')
    assert.equal((await f.challenge()).status, 403)
    assert.ok(f.state.deleted)
  })
}

test('Step 4 rejects approval if startup expires during the final checks', async t => {
  const f = await fixture(t, { profile: 'step4', approvalTimeoutMs: 120_000, logs: state => {
    if (state.calls.some(([call]) => call === 'generation')) state.wallOffset = startupDeadline - epoch - state.at
    return [line()]
  } })
  assert.equal(await f.run(), 1)
  assert.equal((await f.read('evidence')).reason, 'attestation-authorization')
  assert.equal(f.state.approved, false)
  assert.ok(f.state.deleted)
})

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
  assert.equal((await f.read('evidence')).reason, 'attestation-drift')
  assert.ok(f.state.output.includes('ALERT ATTESTATION_COMPROMISED cause=log_drift'))
  assert.equal((await f.read('evidence')).firstDriftCause, 'log_drift')
  assert.ok(f.state.calls.findIndex(([call]) => call === 'revoke') < f.state.calls.findIndex(([call]) => call === 'stop'))
  assert.ok(f.state.deleted)
})

const unissued = {status: 'consumed', expiresAt: epoch + 89_000, certificateExists: false,
  certificateExpiresAt: null, certificateRevoked: false}
const issued = {...unissued, certificateExists: true, certificateExpiresAt: epoch + 112_000}

for (const status of ['active', 'consumed']) {
  test(status + ' unissued enrollment retires at the permit cutoff', async t => {
    const f = await fixture(t, {profile: 'step4', startupDeadline: epoch + 200_000,
      enrollmentState: () => ({...unissued, status})})
    assert.equal(await f.run(), 1)
    assert.equal((await f.read('evidence')).reason, 'enrollment-deadline')
    assert.deepEqual(f.state.calls.find(([call]) => call === 'revoke'), ['revoke', 89_000, false])
    assert.ok(!f.state.output.some(line => line.startsWith('ALERT')))
  })
}

test('15 s polls bracket natural certificate expiry and retire without an alert', async t => {
  const polls = []
  const f = await fixture(t, {profile: 'step4', startupDeadline: epoch + 200_000,
    enrollmentState: state => { polls.push(state.at); return issued }})
  assert.equal(await f.run(), 0)
  assert.equal((await f.read('evidence')).reason, 'credential-expired')
  assert.deepEqual(polls.slice(-2), [105_000, 120_000])
  assert.deepEqual(f.state.calls.find(([call]) => call === 'revoke'), ['revoke', 120_000, false])
  assert.ok(!f.state.output.some(line => line.startsWith('ALERT')))
})

for (const [name, changed] of [
  ['missing attestation', () => null],
  ['invalid attestation status', () => ({...issued, status: 'revoked'})],
  ['disappearing certificate', () => unissued],
  ['unexpected revocation', () => ({...issued, certificateRevoked: true})],
  ['shortened certificate expiry', () => ({...issued, certificateExpiresAt: epoch + 40_000})],
]) {
  test(name + ' after issuance triggers attestation drift', async t => {
    const f = await fixture(t, {profile: 'step4', enrollmentState: () => issued})
    f.config.controller.enrollmentState = async () => f.state.at === 30_000 ? issued : changed()
    assert.equal(await f.run(), 1)
    assert.equal((await f.read('evidence')).reason, 'attestation-drift')
    assert.deepEqual(f.state.calls.find(([call]) => call === 'revoke'), ['revoke', 45_000, true])
    const cause = name.includes('attestation') ? 'enrollment_row' : 'cert_state'
    assert.ok(f.state.output.includes(`ALERT ATTESTATION_COMPROMISED cause=${cause}`))
    assert.equal((await f.read('evidence')).firstDriftCause, cause)
  })
}

for (const options of [
  {instances: state => [state.at > 30_000 ? {...instance, id: id(9)} : instance]},
  {instances: state => [state.at > 30_000 ? {...instance, machine_id: 'other-machine'} : instance]},
  {instances: state => state.at > 30_000 ? [{...instance, state: 'stopped'}] : [instance], substate: 'stopped'},
]) {
  test('bound instance or machine change triggers attestation drift', async t => {
    const f = await fixture(t, {profile: 'step4', instances: options.instances})
    assert.equal(await f.run(), 1)
    const evidence = await f.read('evidence')
    assert.equal(evidence.reason, 'attestation-drift')
    assert.equal(evidence.firstDriftCause, 'bound_instance_changed')
    const { branch, instanceSubstate } = evidence.attestationPolls.at(-1)
    assert.equal(branch, 'bound_instance_changed')
    assert.equal(instanceSubstate, options.substate ?? 'running')
    assert.ok(f.state.output.includes('ALERT ATTESTATION_COMPROMISED cause=bound_instance_changed'))
  })
}

test('inventory API failure remains a poll error', async t => {
  const f = await fixture(t, {profile: 'step4', inventoryError: state => state.at === 45_000})
  assert.equal(await f.run(), 1)
  const evidence = await f.read('evidence')
  assert.equal(evidence.reason, 'poll')
  assert.equal(evidence.firstDriftCause, 'inventory_read_error')
  assert.equal(evidence.attestationPolls.at(-1).instanceSubstate, 'unobserved')
  assert.ok(f.state.output.some(line => line.includes('stage=poll')))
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
    if (failure === 'timeout') assert.equal((await f.read('evidence')).reason, 'poll')
    const revoke = f.state.calls.findIndex(([call]) => call === 'revoke')
    assert.equal(f.state.calls[revoke][2], true)
    assert.ok(revoke < f.state.calls.findIndex(([call]) => call === 'stop'))
    assert.ok(f.state.output.includes('ALERT ATTESTATION_COMPROMISED cause=enrollment_row'))
    assert.equal(f.state.output.includes('ALERT REVOCATION_UNCONFIRMED'), failure === 'revocation failure')
    if (failure === 'revocation failure') assert.ok(f.state.output.some(line => line.startsWith('MANUAL FALLBACK:')))
    assert.ok(f.state.deleted)
  })
}

for (const [name, options, reason] of [
  ['missing by startup deadline', { logs: () => [] }, 'startup-deadline'],
  ['multiple running instances', { instances: () => [instance, { ...instance, id: id(9) }] }, 'poll'],
  ['machine drift', { instances: s => [s.at ? { ...instance, machine_id: 'different' } : instance] }, 'attestation-drift'],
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

test('Step 4 rejects invalid log evidence before operator approval without an alert', async t => {
  const f = await fixture(t, { profile: 'step4', logs: () => [line({ time: iso(epoch - 1) })] })
  assert.equal(await f.run(), 1)
  assert.equal((await f.read('evidence')).reason, 'attestation-evidence-invalid')
  assert.equal(f.state.approved, false)
  assert.ok(f.state.output.some(line => line.includes('stage=attestation-evidence-invalid ')))
  assert.ok(!f.state.output.some(line => line.startsWith('ALERT ')))
})
