'use strict'

const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { createStep5Job, fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { singleRunning } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

function pcm(frames = 12_000) {
  const buffer = Buffer.alloc(44 + frames * 2)
  buffer.write('RIFF')
  buffer.writeUInt32LE(buffer.length - 8, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(24_000, 24)
  buffer.writeUInt32LE(48_000, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(frames * 2, 40)
  return buffer
}

// Synthetic provider records for the in-flight receipt and clock-skew cases.
const replayGroup = 'slipupclipz-cloud-desktop-synthetic-step5-aabbcc'
const replayInstance = '11111111-1111-4111-8111-111111111111'
const replayMachine = '22222222-2222-4222-8222-222222222222'
const from = Date.parse('2026-01-01T00:00:00.600Z')
const runDeadline = from + 345_400
const receivedAt = from + 34_426
const replayResource = { type: 'container', labels: { project_name: 'pilot-project',
  container_group_name: replayGroup, instance_id: replayInstance, machine_id: replayMachine } }
const replayItems = [
  { resource: replayResource, json_log: { rehearsal: 'assigned' },
    time: new Date(from + 4_000).toISOString(), receive_time: new Date(from + 4_100).toISOString() },
  { resource: replayResource, json_log: { rehearsal: 'generated', duration_s: 1.44, gen_seconds: 25 },
    time: new Date(from + 34_000).toISOString(), receive_time: new Date(receivedAt).toISOString() },
]

async function setup(t, replayFrom) {
  const root = mkdtempSync(join(tmpdir(), 'slipup-step5-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const group = replayGroup
  const syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', fixtures: [fixture],
    target: { id: randomUUID(), group, organization: 'pilot-org', project: 'pilot-project',
      image: 'ghcr.io/pilot-fixture/worker@sha256:' + '1'.repeat(64) } })
  let at = replayFrom ?? Date.now()
  const binding = { generationId: randomUUID(), instanceId: randomUUID(), leaseId: randomUUID(),
    machineId: 'test-machine', deadline: at + 90_000, runDeadline: at + 30_000 }
  if (replayFrom !== undefined) Object.assign(binding, { runDeadline, deadline: runDeadline + 60_000,
    instanceId: replayInstance, machineId: replayMachine })
  const instance = { id: binding.instanceId, machine_id: binding.machineId, state: 'running' }
  const worker = { id: randomUUID(), hostGeneration: binding.generationId, credentialPin: 'fixture-pin', expiresAt: binding.deadline }
  let inventory = [instance]
  let logs = []
  const job = createStep5Job({ root, syntheticPolicy, group, now: () => at,
    lookup: async pin => pin === worker.credentialPin ? { ...worker, podId: binding.instanceId, revoked: false } : null,
    readInventory: async () => {
      const running = singleRunning({ record: { current_state: { status: 'running' } }, instances: inventory })
      if (running?.instanceId !== binding.instanceId || running.machineId !== binding.machineId) throw Error('drift')
    },
    readExecutionLogs: async () => logs })
  job.bind(binding, worker.id)
  const signal = new AbortController().signal
  const request = { worker, signal }
  const assignment = await job.handleWorker({ ...request, operation: 'assignment' })
  const reference = peer => job.handleWorker({ ...request, worker: peer, operation: 'reference', executionId: assignment.executionId })
  async function upload(bytes = pcm(), extra = {}) {
    const input = { ...request, executionId: assignment.executionId, bytes, operation: 'result',
      metadata: { generationId: binding.generationId, leaseId: binding.leaseId,
        sha256: createHash('sha256').update(bytes).digest('hex'), ...extra.metadata },
      ...('executionId' in extra && { executionId: extra.executionId }) }
    const release = job.authorizeUpload(input)
    try { return await job.handleWorker(input) }
    finally { release() }
  }
  function proof(changes, receiveSkewMs = 0) {
    const time = new Date(at += 1000).toISOString()
    logs = [{ resource: { type: 'container', labels: { project_name: 'pilot-project', container_group_name: group,
      instance_id: binding.instanceId, machine_id: binding.machineId, ...changes } },
    json_log: { rehearsal: 'generated', duration_s: 0.5, gen_seconds: 1 }, time, receive_time: new Date(at + receiveSkewMs).toISOString() }]
  }
  return { assignment, binding, job, reference, worker, upload, proof,
    replay: (end, items) => { at = end; logs = items },
    denials: () => readFileSync(join(root, 'step5-media', 'result-denials.jsonl'), 'utf8'),
    atDeadline: () => { at = binding.runDeadline },
    drift: change => { inventory = [{ ...instance, ...change }] },
    receiptExists: () => existsSync(join(root, 'step5-media', 'receipt.json')) }
}

test('reference requires the assigned worker, generation and certificate pin', async t => {
  const { reference, worker, assignment } = await setup(t)
  for (const change of [{ id: randomUUID() }, { hostGeneration: randomUUID() }, { credentialPin: 'wrong' }]) {
    await assert.rejects(reference({ ...worker, ...change }))
  }
  assert.equal(createHash('sha256').update(await reference(worker)).digest('hex'), assignment.referenceSha256)
  await assert.rejects(reference(worker))
})

test('result requires a separate exit observation and commits exactly once with no stream label', async t => {
  const { reference, worker, upload, proof, receiptExists, job, binding } = await setup(t)
  await reference(worker)
  assert.deepEqual(await upload(), { pending: true })
  assert.equal(receiptExists(), false)
  proof(undefined, -1_100)
  const contenders = await Promise.allSettled([upload(), upload()])
  assert.equal(contenders.filter(value => value.status === 'fulfilled').length, 1)
  assert.ok(contenders.some(value => value.value?.received === true))
  assert.equal(job.verified(binding), true)
  await assert.rejects(upload())
})

test('result stays pending when the generated log has an explicit stderr stream', async t => {
  const { reference, worker, upload, proof, receiptExists } = await setup(t)
  await reference(worker)
  proof({ stream: 'stderr' })
  assert.deepEqual(await upload(), { pending: true })
  assert.equal(receiptExists(), false)
})

for (const [label, bytes, metadata, executionId] of [
  ['wrong execution', pcm(), {}, randomUUID()],
  ['wrong generation', pcm(), { generationId: randomUUID() }],
  ['wrong lease', pcm(), { leaseId: randomUUID() }],
  ['wrong sha256', pcm(), { sha256: '0'.repeat(64) }],
  ['malformed WAV', Buffer.alloc(44)],
  ['oversized WAV', Buffer.alloc(12 * 1024 * 1024 + 1)],
  ['short WAV', pcm(7199)],
]) {
  test('rejects ' + label, async t => {
    const { reference, worker, upload, proof, receiptExists } = await setup(t)
    await reference(worker)
    proof()
    await assert.rejects(upload(bytes, { metadata, ...(executionId && { executionId }) }))
    assert.equal(receiptExists(), false)
  })
}

for (const [label, mutate] of [
  ['deadline', state => state.atDeadline()],
  ['instance drift', state => state.drift({ id: randomUUID() })],
  ['machine drift', state => state.drift({ machine_id: 'new-machine' })],
  ['log from a different machine', state => state.proof({ machine_id: 'new-machine' })],
]) {
  test('rejects result after ' + label, async t => {
    const state = await setup(t)
    await state.reference(state.worker)
    state.proof()
    mutate(state)
    await assert.rejects(state.upload())
    assert.equal(state.receiptExists(), false)
  })
}

for (const [label, skew] of [['in-flight ingestion', 0], ['host 500 ms behind', -500], ['host 750 ms ahead', 750]]) {
  test('accepts synthetic provider records with ' + label, async t => {
    const state = await setup(t, from + skew)
    await state.reference(state.worker)
    state.replay(receivedAt - 300 + skew, replayItems)
    assert.deepEqual(await state.upload(pcm(34_560)), { received: true })
    assert.equal(state.job.verified(state.binding), true)
  })
}

for (const [label, reason, mutate, end = receivedAt - 300] of [
  ['receipt at deadline', 'exit_run_deadline', item => { item.receive_time = new Date(runDeadline).toISOString() }, runDeadline - 1],
  ['receipt after deadline', 'exit_run_deadline', item => { item.receive_time = new Date(runDeadline + 1).toISOString() }, runDeadline - 1],
  ['receipt beyond skew', 'exit_receive_late', () => {}, receivedAt - 5001],
  ['different instance', 'exit_labels', item => { item.resource.labels.instance_id = randomUUID() }],
  ['second distinct record', 'exit_duplicate', (item, items) => {
    items.push({ ...item, receive_time: new Date(receivedAt + 1).toISOString() })
  }],
  ['different duration', 'exit_duration', item => { item.json_log.duration_s = 1.5 }],
  ['generation exceeds elapsed plus tolerance', 'exit_gen_time', item => {
    item.json_log.gen_seconds = (Date.parse(item.time) - from + 1001) / 1000
  }],
]) {
  test('denies synthetic provider replay with ' + label, async t => {
    const state = await setup(t, from)
    await state.reference(state.worker)
    const items = structuredClone(replayItems)
    mutate(items.find(item => item.json_log?.rehearsal === 'generated'), items)
    state.replay(end, items)
    await assert.rejects(state.upload(pcm(34_560)), { message: 'step5_job_denied', reason })
    assert.equal(state.job.lastDenialReason(), reason)
    assert.equal(state.receiptExists(), false)
  })
}

test('writes exactly one private denial line containing only the allowed fields', async t => {
  const state = await setup(t, from)
  await state.reference(state.worker)
  await assert.rejects(state.upload(pcm(), { executionId: 'untrusted-id' }))
  assert.equal(state.denials(), JSON.stringify({
    reason: 'authorize_binding', time: new Date(from).toISOString(), executionId: state.assignment.executionId,
  }) + '\n')
})
