'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync, randomUUID } = require('node:crypto')
const { test } = require('node:test')
const { createSaladPilotAuthority } = require('../../netlify/lib/cloud-ai/provider/salad-authority.cjs')
const { createRetirementSigner, createSaladRetirementCheck, createArmSigner, createArmVerifier } =
  require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')

test('watchdog arm confirms exact group, price and lease with a short-lived signed heartbeat', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  let at = Date.now(), evidence, ready = false
  const target = { group: 'slipupclipz-cloud-desktop-test', groupId: randomUUID(), leaseId: randomUUID(),
    image: 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:'+'a'.repeat(64),
    hourlyMicros: 200_000, deadline: at + 1_800_000 }
  const sign = createArmSigner({ privateKey, supervisionReady:async()=>ready, now:()=>at })
  const verify = createArmVerifier({ publicKey, readArm:async()=>evidence, now:()=>at })
  assert.equal(await verify(target),false)
  await assert.rejects(sign(target),/watchdog_not_armed/)
  ready = true
  evidence = await sign(target)
  assert.equal(await verify(target),true)
  assert.equal(await verify({...target,groupId:randomUUID()}),false)
  assert.equal(await verify({...target,hourlyMicros:100000}),false)
  assert.equal(await verify({...target,leaseId:randomUUID()}),false)
  at += 15000
  assert.equal(await verify(target),false)
})

test('one start per durable pilot and no release without an independently signed exact retirement', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const at = Date.now()
  const binding = { group: 'slipupclipz-cloud-desktop-local', groupId: randomUUID(), leaseId: randomUUID(),
    image: 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:' + 'f'.repeat(64),
    deadline: at + 120_000, hourlyMicros: 200_000 }
  const lease = { id: binding.leaseId, phase: 'ready', deadline: binding.deadline, lastObservationAt: at }
  const state = { lease, disabled: false }
  const repository = { sharedGpuTransaction: async fn => structuredClone(fn(state, { at })) }
  const worker = { id: randomUUID(), hostGeneration: randomUUID() }
  const instance = randomUUID()
  let armed = false, sealed = false, revoked = false, evidence
  const options = { repository, armIsCurrent: async () => armed, watchdogPublicKey: publicKey,
    resolveWorker: async found => found === instance ? worker : null, readRetirement: async () => evidence }
  const authority = createSaladPilotAuthority(options)
  assert.equal(await authority.claimOneShotStart(binding), false)
  assert.equal(await authority.nextObservation(binding), 1)
  armed = true
  assert.deepEqual(await Promise.all([authority.claimOneShotStart(binding), authority.claimOneShotStart(binding)]), [true, false])
  assert.equal(await authority.registeredWorker(binding, instance), 'verified')
  assert.deepEqual(await authority.activeWorker({ leaseId: binding.leaseId }), worker)
  assert.deepEqual(await authority.activeWorker({ leaseId: binding.leaseId, expectedTarget: binding }),worker)
  for (const changes of [{groupId:randomUUID()},{group:'slipupclipz-cloud-desktop-other'},{image:'wrong-image'}]) {
    assert.equal(await authority.activeWorker({leaseId:binding.leaseId,expectedTarget:{...binding,...changes}}),null)
  }
  armed = false
  assert.equal(await authority.activeWorker({ leaseId: binding.leaseId }), null)
  armed = true
  const restarted = createSaladPilotAuthority(options)
  assert.equal(await restarted.claimOneShotStart(binding), false)
  assert.equal(await restarted.nextObservation(binding), 2)
  assert.equal(await authority.registeredWorker(binding, randomUUID()), 'replaced')

  const sign = createRetirementSigner({ privateKey, verifyRetirement: async () => sealed,
    verifyRevocation: async () => revoked, now: () => at })
  await assert.rejects(sign(binding, worker.hostGeneration), /watchdog_retirement_unverified/)
  sealed = true
  await assert.rejects(sign(binding, worker.hostGeneration), /watchdog_retirement_unverified/)
  revoked = true
  evidence = await sign({ ...binding, groupId: randomUUID() }, worker.hostGeneration)
  assert.equal(await authority.sealedStop(binding), false)
  evidence = await sign(binding, randomUUID())
  assert.equal(await authority.sealedStop(binding), false)
  evidence = await sign(binding, worker.hostGeneration)
  assert.equal(await restarted.sealedStop(binding), true)
  assert.equal(state.disabled, true)
  assert.equal(await restarted.activeWorker({ leaseId: binding.leaseId }), null)
})

test('independent retirement requires exact stopped identity, zero instances, and confirmed removal', async () => {
  const target = { group: 'slipupclipz-cloud-desktop-local', groupId: randomUUID() }
  const base = 'https://api.salad.com/api/public/organizations/slipupclipz/projects/default/containers'
  const path = base + '/' + target.group
  const group = { id: target.groupId, name: target.group, organization_name: 'slipupclipz', project_name: 'default',
    current_state: { status: 'stopped', instance_status_counts: {
      allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0,
    } } }
  let instances = [{}], deleted = false, visible = true, deletes = 0
  const retire = createSaladRetirementCheck({ target, key: 'fixture', async send(url, request) {
    assert.equal(request.redirect, 'error')
    if (request.method === 'DELETE') {
      assert.equal(url, path)
      deletes++
      deleted = true
      return new Response(null, { status: 202 })
    }
    if (url === path) return deleted ? new Response(null, { status: 404 }) : Response.json(group)
    if (url === path + '/instances') return Response.json({ instances })
    assert.equal(url, base)
    return Response.json({ items: visible ? [group] : [] })
  } })
  assert.equal(await retire({ ...target, groupId: randomUUID() }), false)
  assert.equal(await retire(target), false)
  assert.equal(deletes, 0)
  instances = []
  assert.equal(await retire(target), false)
  assert.equal(deletes, 1)
  visible = false
  assert.equal(await retire(target), false) // Initial 404 cannot establish deletion provenance.
  assert.equal(deletes, 1)
  deleted = false // Simulate a fresh rehearsal.
  assert.equal(await retire(target), true)
})
