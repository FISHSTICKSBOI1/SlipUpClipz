'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync } = require('node:crypto')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const pilot = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const watchdog = require('../../tools/desktop-cloud-preview/salad-watchdog-rehearsal.cjs')
const { createRetirementVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')

const group = 'slipupclipz-cloud-desktop-test'
const target = {
  group, groupId: '00000000-0000-4000-8000-000000000001',
  leaseId: '00000000-0000-4000-8000-000000000002', image: pilot.image, deadline: 1_800_000,
}
const probe = { exec: { command: ['/fixture-probe'] }, period_seconds: 15 }
const probes = { startup_probe: probe, readiness_probe: probe, liveness_probe: probe }
const reader = { username: 'fixture-reader', password: 'fixture-token' }
const key = 'fixture-management-key'
const watchdogKey = 'fixture-watchdog-key'
const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const collection = '/api/public/organizations/pilot-org/projects/pilot-project/containers'
const path = collection + '/' + group
const definition = {
  name: group, replicas: 1, priority: 'high', autostart_policy: false, restart_policy: 'never',
  container: {
    image: pilot.image, image_caching: true,
    command: ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py'],
    resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: ['a5db5c50-cbcb-4596-ae80-6a0c8090d80f'] },
  },
  ...probes,
}

async function fixture(t) {
  const state = {
    calls: [], inventory: [], stopped: 'stopped', deleted: false, deleteWorks: true,
    key, now: 0, pendingChange: false, absenceReads: 0, reappearAfterFirst404: false, counts: {
      allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0,
    },
  }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    state.calls.push({
      method: req.method, url: req.url, key: req.headers['salad-api-key'], at: state.now,
      cache: req.headers['cache-control'], body: body ? JSON.parse(body) : undefined,
    })
    function reply(status, payload) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(payload === undefined ? undefined : JSON.stringify(payload))
    }
    if (req.headers['salad-api-key'] !== state.key) return reply(403, { requestHeader: req.headers['salad-api-key'] })
    if (req.method === 'POST' && req.url === collection) return reply(201)
    if (req.method === 'POST' && req.url === path + '/stop') return reply(202)
    if (req.method === 'DELETE' && req.url === path) {
      state.deleted = state.deleteWorks
      return reply(202)
    }
    if (req.method === 'GET' && req.url === path + '/instances') return reply(200, { instances: state.inventory })
    if (req.method === 'GET' && req.url === path) {
      if (state.deleted && (!state.reappearAfterFirst404 || state.absenceReads === 0)) {
        state.absenceReads++
        return reply(404)
      }
      return reply(200, {
        ...definition, id: target.groupId, organization_name: 'pilot-org', project_name: 'pilot-project',
        pending_change: state.pendingChange,
        current_state: { status: state.stopped, instance_status_counts: state.counts },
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
  const rehearsal = options => watchdog.rehearse({
    ...connection, target, key: watchdogKey, neverStarted: true, ...keys,
    wait: async ms => { state.now += ms }, monotonic: () => state.now, ...options,
  })
  return { state, connection, rehearsal }
}

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'salad-step2-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return name => join(dir, name)
}

test('create sends the exact shape and read confirms stopped, empty and matching', async t => {
  const { state, connection } = await fixture(t)
  await pilot.manageGroup({ ...connection, action: 'create', group, probes, key, reader })
  await pilot.manageGroup({ ...connection, action: 'read', group, probes, key })
  assert.deepEqual(state.calls.map(call => [call.method, call.url]), [
    ['POST', collection], ['GET', path], ['GET', path + '/instances'], ['GET', path], ['GET', path + '/instances'],
  ])
  assert.deepEqual(state.calls[0].body, {
    ...definition, container: { ...definition.container, registry_authentication: { basic: reader } },
  })
  state.pendingChange = true
  await assert.rejects(pilot.manageGroup({ ...connection, action: 'read', group, probes, key }), /group verification/)
})

test('Salad CLI emits only the failure line when the API reflects its auth header', async t => {
  const { state, connection } = await fixture(t)
  const file = await scratch(t)
  await writeFile(file('probes.json'), JSON.stringify(probes))
  const output = []
  assert.equal(await pilot.runCli(['read', group, file('probes.json'), '--profile', 'step2'], {
    prompt: async () => 'fixture-wrong-key', run: input => pilot.manageGroup({ ...input, ...connection }),
    output: line => output.push(line),
  }), 1)
  assert.equal(state.calls[0].key, 'fixture-wrong-key')
  assert.deepEqual(output, ['FAIL SALAD_PILOT_GROUP'])
})

test('watchdog waits 15 seconds, checks absence twice and writes a verified bound receipt', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  const file = await scratch(t)
  await Promise.all([writeFile(file('private.pem'), keys.privateKey), writeFile(file('public.pem'), keys.publicKey)])
  const output = []
  assert.equal(await watchdog.runCli([
    group, target.groupId, target.leaseId, String(target.deadline), file('private.pem'), file('public.pem'),
    file('receipt.json'), '--never-started',
  ], {
    prompt: async () => watchdogKey, run: rehearsal, output: line => output.push(line),
  }), 0)
  assert.deepEqual(output, ['PASS SALAD_WATCHDOG_REHEARSAL'])
  assert.deepEqual(state.calls.map(call => [call.method, call.url, call.at]), [
    ['GET', path, 0], ['POST', path + '/stop', 0], ['GET', path, 0], ['GET', path + '/instances', 0],
    ['GET', path, 15_000], ['GET', path + '/instances', 15_000],
    // Absence reads are spaced 5 s apart (Claude review).
    ['DELETE', path, 15_000], ['GET', path, 15_000], ['GET', path, 20_000],
  ])
  assert.ok(state.calls.every(call => call.key === watchdogKey && call.cache.includes('no-store')))
  const receipt = JSON.parse(await readFile(file('receipt.json'), 'utf8'))
  assert.deepEqual(receipt.target, target)
  const verify = createRetirementVerifier({ publicKey: keys.publicKey })
  assert.equal(verify(target, null, receipt.evidence), true)
  assert.equal(verify({ ...target, deadline: target.deadline + 1 }, null, receipt.evidence), false)
})

test('watchdog aborts without DELETE for a non-stopped group', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  state.stopped = 'running'
  await assert.rejects(rehearsal(), /not stopped and empty/)
  assert.ok(!state.calls.some(call => call.method === 'DELETE'))
})

test('watchdog aborts without DELETE if the second inventory has an instance', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  await assert.rejects(rehearsal({ wait: async ms => { state.now += ms; state.inventory.push({ id: 'fixture' }) } }),
    /not stopped and empty/)
  assert.ok(!state.calls.some(call => call.method === 'DELETE'))
})

test('watchdog aborts for a nonzero count even with empty inventory', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  state.counts.stopping_count = 1
  await assert.rejects(rehearsal(), /not stopped and empty/)
  assert.ok(!state.calls.some(call => call.method === 'DELETE'))
})

test('DELETE 202 without absence fails and cannot return a receipt', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  state.deleteWorks = false
  await assert.rejects(rehearsal(), /Salad response/)
  assert.deepEqual(state.calls.slice(-2).map(call => call.method), ['DELETE', 'GET'])
})

test('a single 404 after DELETE cannot return a receipt', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  state.reappearAfterFirst404 = true
  await assert.rejects(rehearsal(), /Salad response/)
  assert.deepEqual(state.calls.slice(-3).map(call => call.method), ['DELETE', 'GET', 'GET'])
  assert.equal(state.absenceReads, 1)
})

test('a group missing before Stop requires operator review and no mutation', async t => {
  const { state, rehearsal } = await fixture(t)
  state.key = watchdogKey
  state.deleted = true
  const file = await scratch(t)
  await Promise.all([writeFile(file('private.pem'), keys.privateKey), writeFile(file('public.pem'), keys.publicKey)])
  const output = []
  assert.equal(await watchdog.runCli([
    group, target.groupId, target.leaseId, String(target.deadline), file('private.pem'), file('public.pem'),
    file('receipt.json'), '--never-started',
  ], {
    prompt: async () => watchdogKey, run: rehearsal, output: line => output.push(line),
  }), 1)
  assert.deepEqual(output, ['FAIL SALAD_GROUP_MISSING_OPERATOR_REVIEW'])
  assert.deepEqual(state.calls.map(call => call.method), ['GET'])
  await assert.rejects(readFile(file('receipt.json')), { code: 'ENOENT' })
})
