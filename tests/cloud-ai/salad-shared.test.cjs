'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createIsolatedSaladProvider } = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')
const { createSharedGpu } = require('../../netlify/lib/cloud-ai/shared-gpu.cjs')

const groupId = '00000000-0000-4000-8000-000000000001'
const leaseId = '00000000-0000-4000-8000-000000000002'
const workerId = '00000000-0000-4000-8000-000000000003'
const gpuClass = 'a5db5c50-cbcb-4596-ae80-6a0c8090d80f'
const probe = { exec: { command: ['/fixture-probe'] }, period_seconds: 15 }
const target = {
  organization: 'slipupclipz', project: 'default', group: 'slipupclipz-cloud-desktop-test', id: groupId,
  gpuClass, priority: 'high', hourlyMicros: 200_000, command: ['/synthetic-worker'],
  image: 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:' + 'a'.repeat(64),
  startup_probe: probe, readiness_probe: probe, liveness_probe: probe,
}
const binding = { leaseId, gpuClass, priority: 'high', hourlyMicros: 200_000, deadline: 5_400_000 }

function fixture() {
  const group = { id: groupId, name: target.group, organization_name: target.organization,
    project_name: target.project, replicas: 1, autostart_policy: false, pending_change: false,
    restart_policy: 'never', priority: 'high', startup_probe: probe, readiness_probe: probe, liveness_probe: probe,
    container: { image: target.image, image_caching: true, command: target.command,
      resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [gpuClass] } },
    current_state: { status: 'stopped', instance_status_counts: {
      allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0,
    } } }
  const calls = []
  const state = { instances: [], armed: true, claimed: false, lost: false, sealed: false, worker: 'unknown' }
  let sequence = 0
  const provider = createIsolatedSaladProvider({ target, key: 'fixture-key',
    authority: {
      claimOneShotStart(bind) {
        assert.equal(bind.groupId, groupId)
        assert.equal(bind.hourlyMicros, 200_000)
        if (!state.armed || state.claimed) return false
        state.claimed = true
        return true
      },
      nextObservation: () => ++sequence,
      registeredWorker(_bind, id) { assert.equal(id, workerId); return state.worker },
      sealedStop: () => state.sealed,
      supervisionIsCurrent: () => state.armed,
    },
    async send(url, options) {
      const path = 'https://api.salad.com/api/public/organizations/slipupclipz/projects/default/containers/' + target.group
      const suffix = url.slice(path.length)
      assert.equal(url, path + suffix)
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers['Salad-Api-Key'], 'fixture-key')
      calls.push([options.method, suffix])
      if (options.method === 'GET') return Response.json(suffix === '/instances' ? { instances: state.instances } : group)
      if (state.lost && suffix === '/start') throw Error('private provider error')
      return new Response(null, { status: 202 })
    },
  })
  return { provider, state, calls, group }
}

test('Salad Start validates pinned target and independent arm, and a lost Start is never repeated', async () => {
  const { provider, state, calls, group } = fixture()
  await assert.rejects(provider.start({ ...binding, hourlyMicros: 50 }), /salad_lease_mismatch/)
  group.networking = { port: 80 }
  await assert.rejects(provider.start(binding), /salad_start_preflight/)
  delete group.networking
  state.armed = false
  await assert.rejects(provider.start(binding), /salad_start_not_armed/)
  state.armed = true
  state.lost = true
  await assert.rejects(provider.start(binding), /^Error: salad_management_unavailable$/)
  await assert.rejects(provider.start(binding), /salad_start_not_armed/)
  assert.deepEqual(calls.filter(([method]) => method === 'POST'), [['POST', '/start']])
})

test('Salad reports observed progress and requires the matching registered worker for readiness', async () => {
  const { provider, state, group } = fixture()
  group.current_state.status = 'deploying'
  state.instances = [{ id: workerId, state: 'downloading', pulling_progress: 35.6 }]
  assert.deepEqual(await provider.observe(binding), { leaseId, sequence: 1, phase: 'downloading', downloadPercent: 35 })
  state.instances[0].pulling_progress = 500
  assert.deepEqual(await provider.observe(binding), { leaseId, sequence: 2, phase: 'downloading' })
  group.current_state.status = 'running'
  state.instances[0] = { id: workerId, state: 'running', started: true, ready: true }
  assert.equal((await provider.observe(binding)).phase, 'initializing')
  state.worker = 'verified'
  assert.equal((await provider.observe(binding)).phase, 'ready')
  state.armed = false
  assert.equal((await provider.observe(binding)).phase, 'interrupted')
  state.armed = true
  state.worker = 'replaced'
  assert.equal((await provider.observe(binding)).phase, 'interrupted')
  state.instances.push({ ...state.instances[0] })
  assert.equal((await provider.observe(binding)).phase, 'interrupted')
})

test('Stop can remediate configuration drift but rejects a different group, and requires independent fencing', async () => {
  const { provider, group, state, calls } = fixture()
  assert.equal((await provider.observe(binding)).phase, 'starting')
  assert.equal((await provider.observe({ ...binding, wasReady: true })).phase, 'interrupted')
  group.replicas = 2
  await provider.stop(binding)
  assert.deepEqual(calls.at(-1), ['POST', '/stop'])
  group.id = workerId
  await assert.rejects(provider.stop(binding), /salad_target_unverified/)
  assert.equal(calls.filter(([method]) => method === 'POST').length, 1)
  state.sealed = true
  assert.deepEqual(await provider.observe(binding), { leaseId, sequence: 3, phase: 'stopped', fenced: true })
})

test('the transactional lifecycle keeps the budget and lease reserved after an ambiguous hosted Start', async () => {
  const { provider, state, calls } = fixture()
  state.lost = true
  let at = 10_000
  const data = { lease: null, spent: {}, disabled: false }
  const repository = {
    async sharedGpuTransaction(mutate) {
      return structuredClone(mutate(data, { at, queued: false, occupied: false }))
    },
  }
  const config = { gpuClass, hourlyMicros: 200_000, dailyBudgetMicros: 300_000, startupMinutes: 1 }
  assert.throws(() => createSharedGpu({ repository, provider: { ...provider, kind: 'salad' }, config }),
    /shared_gpu_simulation_required/)
  const lifecycle = createSharedGpu({ repository, provider, config })
  await Promise.all([lifecycle.request(), lifecycle.request()])
  assert.equal(calls.filter(([method, path]) => method === 'POST' && path === '/start').length, 1)
  assert.equal((await lifecycle.status()).phase, 'starting')
  await lifecycle.tick()
  assert.equal((await lifecycle.status()).phase, 'starting')
  at += 60_001
  await lifecycle.tick()
  assert.equal((await lifecycle.status()).phase, 'stopping')
  assert(data.lease)
  assert.deepEqual(data.spent, {})
  state.sealed = true
  await lifecycle.tick()
  assert.equal((await lifecycle.status()).phase, 'stopped')
  assert.equal(data.lease, null)
  assert(data.spent[0] > 0)
})
