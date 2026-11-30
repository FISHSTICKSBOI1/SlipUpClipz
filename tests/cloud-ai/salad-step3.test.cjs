'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { approvedGroup, runCli: pilotCli, manageGroup } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { runCli, supervise } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { createRetirementVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')

const group = 'slipupclipz-cloud-desktop-step3-test'
const groupId = '00000000-0000-4000-8000-000000000001'
const leaseId = '00000000-0000-4000-8000-000000000002'
const path = '/api/public/organizations/slipupclipz/projects/default/containers/' + group
const logsPath = '/api/public/organizations/slipupclipz/log-entries'
const key = 'fixture-watchdog-key-secret'
const epoch = Date.parse('2026-01-01T00:01:00Z')
const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const approved = approvedGroup('step3')
const capability = {
  purpose: 'host_preflight_only', non_root: true, cgroup_v2_visible: true, cgroup_root_writable_by_probe: false,
  instance_compute_inventory_available: false, independent_execution_fencing_verified: false,
}
const identity = {
  header: { alg: 'RS256', kid: 'fixture', typ: 'JWT', secret: key },
  claim_names: ['iss', 'project_id', 'email', key],
  claims: { iss: 'https://identity.example', project_id: 'fixture-id', exp: 1, iat: 0, email: 'secret-claim-value', kid: key },
  signature_valid: true, lifetime_seconds: 1, token: key,
}
const labels = { container_group_name: group, instance_id: 'first-instance', machine_id: 'first-machine' }
const entry = body => ({ resource: { labels }, ...body })
const logItems = [
  entry({ text_log: 'secret-text-log' }),
  entry({ json_log: { ...capability, unexpected: 'unexpected-capability-field' } }),
  { ...entry({ json_log: { salad_identity: { error: 'stale_instance' } } }),
    resource: { labels: { ...labels, instance_id: 'stale-instance' } } },
  entry({ json_log: capability }),
  entry({ json_log: { salad_identity: identity } }),
]

async function fixture(t, options = {}) {
  const state = { at: 0, startAt: null, stopAt: null, deleted: false, calls: [], output: [] }
  const events = new EventEmitter()
  const outDir = await mkdtemp(join(tmpdir(), 'salad-step3-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const call = { method: req.method, url: req.url, at: state.at,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined }
    state.calls.push(call)
    function reply(status, payload) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(payload === undefined ? undefined : JSON.stringify(payload))
    }
    if (req.headers['salad-api-key'] !== key) return reply(403, { reflected: req.headers['salad-api-key'] })
    if (req.method === 'POST' && req.url === path + '/start') {
      state.startAt = state.at
      options.onStart?.(events)
      return reply(options.startStatus ?? 202, { reflected: key })
    }
    if (req.method === 'POST' && req.url === path + '/stop') {
      state.stopAt = state.at
      return reply(options.stopStatus ?? 202, { reflected: key })
    }
    if (req.method === 'DELETE' && req.url === path) {
      state.deleted = true
      return reply(202)
    }
    if (req.method === 'POST' && req.url === logsPath) {
      if (options.rateLimit && state.calls.filter(c => c.url === logsPath).length === 1) return reply(429, { reflected: key })
      return reply(200, { items: options.noLogs ? [] : logItems })
    }
    if (req.method === 'POST' && req.url === path.slice(0, path.lastIndexOf('/'))) return reply(201)
    const sinceStop = state.at - state.stopAt
    const draining = state.stopAt !== null &&
      (sinceStop < (options.drainMs ?? 15_000) || (options.resumesAfterDrain === true && sinceStop >= 30_000))
    const running = state.startAt !== null && state.stopAt === null
    const active = running || draining
    const reallocated = options.reallocate && running && state.at >= 15_000
    const instances = active ? [{ id: reallocated ? 'second-instance' : labels.instance_id, machine_id: labels.machine_id }] : []
    if (req.method === 'GET' && req.url === path + '/instances') return reply(200, { instances })
    if (req.method === 'GET' && req.url === path) {
      if (state.deleted) return reply(404)
      const drift = options.drift || (options.driftDuringRun && running)
      return reply(200, {
        name: group, id: groupId, organization_name: 'slipupclipz', project_name: 'default',
        replicas: drift ? 2 : 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
        startup_probe: approved.startup_probe, liveness_probe: approved.liveness_probe, readiness_probe: approved.readiness_probe,
        container: {
          image: approved.image, command: approved.command, image_caching: true,
          resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [approved.gpuClass] },
        },
        current_state: { status: running ? 'running' : draining ? 'stopping' : 'stopped', instance_status_counts: {
          allocating_count: 0, creating_count: 0, running_count: Number(running), stopping_count: Number(draining),
        } },
      })
    }
    return reply(500)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const connection = { base: 'http://127.0.0.1:' + server.address().port, allowTestLoopback: true }
  const run = input => supervise({
    action: 'run', group, groupId, leaseId, maxMinutes: 5, ...keys, key, outDir, events, ...connection,
    now: () => epoch + state.at, monotonic: () => state.at, wait: async ms => { state.at += ms },
    output: line => state.output.push(line), ...input,
  })
  const read = async file => JSON.parse(await readFile(join(outDir, file + '.json'), 'utf8'))
  const assertRetired = async (reason, stops = options.stopStatus >= 500 ? 4 : 1) => {
    // A failing Stop is retried (bounded) before relying on drain; Claude/Codex review.
    assert.equal(state.calls.filter(c => c.url === path + '/stop').length, stops)
    assert.deepEqual(state.calls.slice(-3).map(({ method, url }) => [method, url]),
      [['DELETE', path], ['GET', path], ['GET', path]])
    assert.equal(state.calls.at(-1).at - state.calls.at(-2).at, 5_000)
    const { target, evidence } = await read('receipt')
    assert.deepEqual(target, { group, groupId, leaseId, image: approved.image, deadline: epoch + 300_000 })
    assert.equal(evidence.workerGeneration, null)
    assert.equal(createRetirementVerifier({ publicKey: keys.publicKey, now: () => epoch + state.at })(target, null, evidence), true)
    const observations = await read('evidence')
    const stopped = observations.phases.filter(phase => phase.state === 'stopped' && phase.at >= epoch + state.stopAt)
    assert.ok(stopped.at(-1).at - stopped.at(-2).at >= 15_000)
    assert.equal(observations.reason, reason)
    assert.equal(observations.elapsedSeconds, state.at / 1000)
    assert.ok(!JSON.stringify([state.output, observations]).includes(key))
    return observations
  }
  return { state, events, outDir, run, read, assertRetired, connection }
}

test('captures only sanitized probe evidence, drains, deletes and verifies a receipt', async t => {
  const f = await fixture(t, { stopStatus: 500 })
  assert.equal(await f.run(), 0)
  const evidence = await f.assertRetired('captured')
  assert.deepEqual(evidence.capability, capability)
  assert.deepEqual(evidence.identity, { salad_identity: {
    header: { alg: 'RS256', kid: 'fixture', typ: 'JWT' }, claim_names: ['iss', 'project_id', 'email'],
    claims: { iss: 'https://identity.example', project_id: 'fixture-id', exp: 1, iat: 0 },
    signature_valid: true, lifetime_seconds: 1,
  } })
  assert.equal(evidence.instance_id, labels.instance_id)
  assert.equal(evidence.machine_id, labels.machine_id)
  assert.equal(evidence.stopHttpStatus, 500)
  assert.ok(f.state.output.includes('STOP_NOT_CONFIRMED http=500'))
  assert.ok(f.state.output.some(line => line.startsWith('MANUAL FALLBACK')))
  assert.ok(!/secret-text-log|secret-claim-value|unexpected-capability-field/.test(JSON.stringify(evidence)))
  assert.deepEqual(f.state.calls.find(call => call.url === logsPath).body, {
    query: `resource.type = "container" and resource.labels.project_name = "default" and resource.labels.container_group_name = "${group}"`,
    start_time: '2026-01-01T00:00:00Z', end_time: '2026-01-01T00:01:00Z', page_size: 100, sort_order: 'desc',
  })
  assert.deepEqual(f.state.output, [
    'PHASE stopped instances=0', 'PHASE running instances=1', 'CAPTURED capability', 'CAPTURED identity',
    'STOP_NOT_CONFIRMED http=500',
    'MANUAL FALLBACK: Open the Salad portal, stop the exact container group, and verify its instances are gone.',
    'PHASE stopping instances=1', 'PHASE stopped instances=0', 'PHASE stopped instances=0', 'PASS SALAD_STEP3_PROBE',
  ])
})

test('deadline without logs still retires and spaces log queries', async t => {
  const f = await fixture(t, { noLogs: true })
  assert.equal(await f.run(), 1)
  await f.assertRetired('deadline')
  assert.equal(f.state.stopAt, 300_000)
  assert.deepEqual(f.state.calls.filter(c => c.url === logsPath).map(c => c.at),
    Array.from({ length: 10 }, (_, i) => i * 30_000))
  assert.equal(f.state.output.at(-1), 'FAIL SALAD_STEP3 stage=deadline http=0')
})

test('new instance id aborts and retires', async t => {
  const f = await fixture(t, { noLogs: true, reallocate: true })
  assert.equal(await f.run(), 1)
  const evidence = await f.assertRetired('reallocation')
  assert.equal(evidence.instance_id, labels.instance_id)
  assert.equal(f.state.stopAt, 15_000)
})

test('non-202 start retires without retrying start', async t => {
  const f = await fixture(t, { startStatus: 503 })
  assert.equal(await f.run(), 1)
  await f.assertRetired('start')
  assert.equal(f.state.calls.filter(c => c.url === path + '/start').length, 1)
  assert.equal(f.state.calls.filter(c => c.url === logsPath).length, 0)
  assert.equal(f.state.output.at(-1), 'FAIL SALAD_STEP3 stage=start http=503')
})

test('drain timeout gives the portal fallback and leaves the group undeleted', async t => {
  const f = await fixture(t, { drainMs: 700_000 })
  assert.equal(await f.run(), 1)
  assert.equal(f.state.at - f.state.stopAt, 600_000)
  assert.equal(f.state.deleted, false)
  assert.deepEqual(f.state.output.slice(-2), [
    'FAIL SALAD_STEP3 stage=drain http=0',
    'MANUAL FALLBACK: Open the Salad portal, stop the exact container group, and verify its instances are gone.',
  ])
  await assert.rejects(f.read('receipt'), { code: 'ENOENT' })
})

test('a nonempty confirmation prevents deletion and a receipt', async t => {
  const f = await fixture(t, { resumesAfterDrain: true })
  assert.equal(await f.run(), 1)
  assert.equal(f.state.deleted, false)
  assert.equal(f.state.output.at(-2), 'FAIL SALAD_STEP3 stage=confirm-stopped http=0')
  await assert.rejects(f.read('receipt'), { code: 'ENOENT' })
})

test('signals during Start and retirement cause exactly one retirement', async t => {
  const f = await fixture(t, { onStart: events => {
    events.emit('SIGINT')
    events.emit('unhandledRejection', Error(key))
  } })
  assert.equal(await f.run({ wait: async ms => {
    f.events.emit('SIGTERM')
    f.events.emit('uncaughtException', Error(key))
    f.state.at += ms
  } }), 1)
  await f.assertRetired('SIGINT')
  assert.equal(f.events.listenerCount('SIGINT'), 0)
  assert.equal(f.events.listenerCount('unhandledRejection'), 0)
  assert.equal(f.state.output.at(-1), 'FAIL SALAD_STEP3 stage=interrupted http=0')
})

test('a signal wakes the run poll wait immediately', async t => {
  const f = await fixture(t, { noLogs: true })
  assert.equal(await f.run({ wait: async (ms, _, options) => {
    if (!options) {
      f.state.at += ms
      return
    }
    f.events.emit('SIGTERM')
    assert.equal(options.signal.aborted, true)
    throw Error(key)
  } }), 1)
  await f.assertRetired('SIGTERM')
  assert.equal(f.state.stopAt, 0)
})

test('429 on logs is tolerated and queries resume at the next interval', async t => {
  const f = await fixture(t, { rateLimit: true })
  assert.equal(await f.run(), 0)
  await f.assertRetired('captured')
  assert.deepEqual(f.state.calls.filter(c => c.url === logsPath).map(c => c.at), [0, 30_000])
})

test('emergency-stop CLI retires an already stopped group without Start', async t => {
  const f = await fixture(t, { drainMs: 0 })
  const privateFile = join(f.outDir, 'private.pem')
  const publicFile = join(f.outDir, 'public.pem')
  await Promise.all([writeFile(privateFile, keys.privateKey), writeFile(publicFile, keys.publicKey)])
  assert.equal(await runCli(['emergency-stop', group, groupId, leaseId, '5', privateFile, publicFile,
    f.outDir, '--watchdog-dpapi', 'fixture-record'], {
    readSecret: (record, expected) => {
      assert.equal(record, 'fixture-record')
      assert.equal(expected, 'salad-pilot-watchdog-member.dpapi')
      return key
    },
    run: input => f.run({ ...input, output: line => f.state.output.push(line) }),
  }), 0)
  await f.assertRetired('emergency-stop')
  assert.equal(f.state.startAt, null)
  assert.equal(f.state.calls.filter(c => c.url === logsPath).length, 0)
})

test('profile drift before Start prevents all mutations', async t => {
  const f = await fixture(t, { drift: true })
  assert.equal(await f.run(), 1)
  assert.ok(f.state.calls.every(c => c.method === 'GET'))
  assert.equal(f.state.output.at(-1), 'FAIL SALAD_STEP3 stage=preflight http=0')
})

test('profile drift during the run retires the bound group', async t => {
  const f = await fixture(t, { driftDuringRun: true })
  assert.equal(await f.run(), 1)
  await f.assertRetired('profile-drift')
})

test('HTTP errors and provider-supplied values never expose the watchdog key in output', async t => {
  const f = await fixture(t)
  assert.equal(await f.run({ key: 'wrong-fixture-key' }), 1)
  assert.deepEqual(f.state.output, ['FAIL SALAD_STEP3 stage=preflight http=403'])
})

test('Step 3 group creation uses only the pinned profile and the reader record', async t => {
  const f = await fixture(t)
  const output = []
  const deps = {
    prompt: async () => key, readReader: () => ({ username: 'reader', password: 'reader-token' }),
    run: input => manageGroup({ ...input, ...f.connection }), output: line => output.push(line),
  }
  assert.equal(await pilotCli(['create', group, '--profile', 'step3', '--reader-dpapi', 'fixture-record'], deps), 0)
  const { body } = f.state.calls[0]
  assert.deepEqual(body.container.command, ['/bin/sh', '-c', '/opt/qwen/venv/bin/python -B /opt/qwen/salad_host_preflight.py; exec sleep 900'])
  assert.equal(body.container.image, 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:ca770035db5a7ae1164c1d6d34c9d6d98aa35407d47388959e7a0bc4402873c9')
  for (const [type, exit] of [['startup', 0], ['readiness', 1], ['liveness', 0]]) {
    assert.deepEqual(body[type + '_probe'], {
      exec: { command: ['/bin/sh', '-c', 'exit ' + exit] }, initial_delay_seconds: 0, period_seconds: 10,
      timeout_seconds: 5, success_threshold: 1, failure_threshold: 3,
    })
  }
  assert.deepEqual(output, ['GROUP_ID ' + groupId, 'PASS SALAD_PILOT_GROUP'])
  assert.equal(await pilotCli(['read', group], deps), 1)
  assert.equal(await pilotCli(['read', group, 'probes.json', '--profile', 'step3'], deps), 1)
})

test('emergency-stop still stops and deletes when the receipt keys are unusable', async t => {
  const f = await fixture(t)
  const other = require('node:crypto').generateKeyPairSync('ed25519')
  assert.equal(await f.run({ action: 'emergency-stop',
    publicKey: other.publicKey.export({ type: 'spki', format: 'pem' }) }), 1)
  const tail = f.state.calls.slice(-3).map(({ method, url }) => [method, url])
  assert.deepEqual(tail.map(([method]) => method), ['DELETE', 'GET', 'GET'])
  assert.ok(f.state.output.some(line => line.startsWith('RETIRED_WITHOUT_RECEIPT')))
  assert.ok(f.state.output.includes('FAIL SALAD_STEP3 stage=receipt-keys http=0'))
})

test('supervisor writes a liveness heartbeat for the independent guard', async t => {
  const f = await fixture(t)
  assert.equal(await f.run(), 0)
  const beat = Number(await readFile(join(f.outDir, 'heartbeat'), 'utf8'))
  assert.ok(Number.isSafeInteger(beat) && beat > 0)
})
