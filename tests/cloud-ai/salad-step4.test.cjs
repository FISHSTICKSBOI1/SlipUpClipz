'use strict'

const assert = require('node:assert/strict')
const { createLoopbackTestCert } = require('./tls-test-certs.cjs')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { approvedGroup, manageGroup, runCli: groupCli, step4Target } =
  require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { runCli: supervisorCli, supervise } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { step4Environment, tokenHash } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')

const group = 'slipupclipz-cloud-desktop-synthetic-step4-ab1234'
const groupId = randomUUID()
const leaseId = randomUUID()
const generationId = randomUUID()
const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'test-tunnel-token-ID', TUNNEL_SERVICE_TOKEN_SECRET: 'test-tunnel-token-secret' }
const hashes = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenHash(value)]))
const epoch = Date.now()
const startupDeadline = epoch + 180_000
const apiKey = 'fake-management-key'
const approved = approvedGroup('step4')
const quiet = output => Object.values(tokens).every(token => !output.join('\n').includes(token))

async function fixture(t, drift = () => {}) {
  const { caPem } = createLoopbackTestCert()
  const params = { group, leaseId, caPem, startupDeadline,
    enrollHost: 'pilot-enroll.slipupclipz.com', workerHost: 'pilot-worker.slipupclipz.com' }
  const environment = { ...step4Environment(params), ...tokens }
  const target = { ...step4Target(params, hashes, groupId), hourlyMicros: 100_000 }
  const calls = []
  const output = []
  let created
  const server = createServer(async (req, res) => {
    calls.push([req.method, req.url])
    if (req.method === 'POST' && req.url.endsWith('/containers')) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      created = JSON.parse(Buffer.concat(chunks))
      res.writeHead(201).end()
      return
    }
    if (req.method !== 'GET') { res.writeHead(500).end(); return }
    if (req.url.endsWith('/instances')) { res.end(JSON.stringify({ instances: [] })); return }
    const record = { name: group, id: groupId, organization_name: 'pilot-org', project_name: 'pilot-project',
      replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
      startup_probe: approved.startup_probe, readiness_probe: approved.readiness_probe, liveness_probe: approved.liveness_probe,
      create_time: new Date(epoch - 60_000).toISOString(),
      container: { image: approved.image, command: approved.command, image_caching: true,
        environment_variables: { ...environment },
        resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [approved.gpuClass] } },
      current_state: { status: 'stopped', instance_status_counts: {
        allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0,
      } } }
    drift(record.container.environment_variables)
    res.end(JSON.stringify(record))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const outDir = await mkdtemp(join(tmpdir(), 'salad-step4-'))
  t.after(() => rm(outDir, { recursive: true, force: true }))
  const paramsFile = join(outDir, 'params.json')
  await writeFile(paramsFile, JSON.stringify(params))
  const connection = { base: 'http://127.0.0.1:' + server.address().port, allowTestLoopback: true }
  const keys = generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const privateFile = join(outDir, 'retirement-private.pem')
  const publicFile = join(outDir, 'retirement-public.pem')
  await Promise.all([writeFile(privateFile, keys.privateKey), writeFile(publicFile, keys.publicKey)])
  const digest = '0'.repeat(64)
  const syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
    fixtures: [{ owner: 'pilot_' + digest, referenceSha256: digest, promptDigest: digest }] })
  const unused = async () => assert.fail('attestation or Start ran after preflight failure')
  const config = { target, syntheticPolicy, syntheticOnly: true, generationId, startupDeadline, deadline: epoch + 300_000,
    controller: { reserve: unused, close: unused, approve: unused, enrollmentState: unused },
    authority: { claimOneShotStart: unused, supervisionIsCurrent: unused }, prepareGeneration: unused }
  return { params, paramsFile, environment, calls, output, get created() { return created },
    groupCli: (action = 'create') => {
      const values = [apiKey, 'fixture-user', 'fixture-registry-reader', ...Object.values(tokens)]
      if (action === 'read') values.splice(1, 2)
      return groupCli([action, group, paramsFile, '--profile', 'step4'], {
        prompt: async () => values.shift(), output: line => output.push(line),
        run: args => manageGroup({ ...args, ...connection }),
      })
    },
    run: (overrides = {}) => supervisorCli(['run', group, groupId, leaseId, '5', privateFile, publicFile, outDir,
      '--watchdog-dpapi', 'fixture', '--profile', 'step4', '--log-attested-synthetic'], {
      readSecret: () => apiKey, logAttestation: { ...config, ...overrides }, output: line => output.push(line),
      run: args => supervise({ ...args, ...connection, now: () => epoch }),
    }),
  }
}

test('Step 4 create sources seven pinned environment values from params and masked prompts', async t => {
  const f = await fixture(t)
  assert.equal(await f.groupCli(), 0)
  assert.equal(await f.groupCli('read'), 0)
  assert.deepEqual(f.created.container.environment_variables, f.environment)
  assert.equal(f.created.container.image,
    'ghcr.io/pilot-fixture/worker@sha256:60b531002fb6f860a72dd1be9aef7160d727e2de9a8c2bbedbe4120bb2c41372')
  assert.deepEqual(f.created.container.command,
    ['/bin/sh', '-c', '/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py; exec sleep 900'])
  for (const key of ['startup_probe', 'readiness_probe', 'liveness_probe']) {
    assert.deepEqual(f.created[key], approvedGroup('step3')[key])
  }
  assert.ok(quiet(f.output))
  assert.ok(quiet([await readFile(f.paramsFile, 'utf8')]))
})

for (const [name, drift] of [
  ['extra environment key', env => { env.UNRELATED = 'extra' }],
  ['missing environment key', env => { delete env.TUNNEL_SERVICE_TOKEN_ID }],
  ['wrong exact hostname', env => { env.SLIPUP_PILOT_WORKER_HOST = 'other.slipupclipz.com' }],
  ['token ID hash mismatch', env => { env.TUNNEL_SERVICE_TOKEN_ID += '-mismatch' }],
  ['token secret hash mismatch', env => { env.TUNNEL_SERVICE_TOKEN_SECRET += '-mismatch' }],
  ['startup deadline drift', env => { env.SLIPUP_PILOT_STARTUP_DEADLINE_MS = String(startupDeadline + 1) }],
]) {
  test('Step 4 rejects ' + name + ' before Start and during group verification', async t => {
    const f = await fixture(t, drift)
    assert.equal(await f.run(), 1)
    assert.ok(f.output.includes('FAIL SALAD_STEP4 stage=preflight http=0'))
    assert.equal(await f.groupCli('read'), 1)
    assert.ok(f.calls.every(([method]) => method === 'GET'))
    assert.ok(quiet(f.output))
  })
}

test('Step 4 rejects mismatched supervisor startup deadline and invalid run parameters before provider I/O', async t => {
  const f = await fixture(t)
  assert.equal(await f.run({ startupDeadline: startupDeadline + 1 }), 1)
  assert.equal(await f.run({ approvalTimeoutMs: 120_001 }), 1)
  for (const changes of [{ enrollHost: 'host.slipupclipz.com.example.com' }, { caPem: f.params.caPem.repeat(2) }]) {
    await writeFile(f.paramsFile, JSON.stringify({ ...f.params, ...changes }))
    assert.equal(await f.groupCli(), 1)
  }
  assert.deepEqual(f.calls, [])
  assert.ok(quiet(f.output))
})
