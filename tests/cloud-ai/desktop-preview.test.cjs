const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { createDesktopPreview } = require('./desktop-preview.cjs')

const sample = readFileSync(path.join(__dirname, '../../tools/gpu-smoke/reference.espeak-ng.wav'))
const body = reply => JSON.parse(reply.body)

test('desktop preview uses the existing job and credit contract with a fixed WAV', async () => {
  let execute
  const dispatch = await createDesktopPreview(sample, run => { execute = run })
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 10, reserved: 0 })
  assert.equal((await dispatch('POST', '/cloud-ai/jobs')).statusCode, 403)
  const { id } = body(await dispatch('POST', '/cloud-ai/jobs', true))
  assert.equal(body(await dispatch('GET', `/cloud-ai/jobs/${id}`)).status, 'queued')
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 9, reserved: 1 })
  await execute()
  assert.equal(body(await dispatch('GET', `/cloud-ai/jobs/${id}`)).status, 'succeeded')
  const result = await dispatch('GET', `/cloud-ai/jobs/${id}/audio`)
  assert.deepEqual(Buffer.from(result.body, 'base64'), sample)
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 9, reserved: 0 })
  assert.equal((await dispatch('POST', '/cloud-ai/grant')).statusCode, 404)
})

test('cancelling a queued preview releases the simulated hold and suppresses late work', async () => {
  let execute
  const dispatch = await createDesktopPreview(sample, run => { execute = run })
  const { id } = body(await dispatch('POST', '/cloud-ai/jobs', true))
  assert.equal(body(await dispatch('DELETE', `/cloud-ai/jobs/${id}`)).status, 'cancelled')
  await execute()
  assert.notEqual((await dispatch('GET', `/cloud-ai/jobs/${id}/audio`)).statusCode, 200)
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 10, reserved: 0 })
})

test('isolated desktop client follows real simulator phases and charges only after its sample is ready', async () => {
  let at = Date.now(), execute
  const dispatch = await createDesktopPreview(sample, run => { execute = run }, true, () => at)
  const capacity = '/cloud-ai/capacity'
  assert.deepEqual(body(await dispatch('GET', capacity)), { phase: 'stopped' })
  assert.deepEqual(body(await dispatch('POST', capacity)), { phase: 'starting' })
  at += 1700
  assert.deepEqual(body(await dispatch('GET', capacity)), { phase: 'downloading', downloadPercent: 50 })
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 10, reserved: 0 })
  at += 1800
  assert.deepEqual(body(await dispatch('GET', capacity)), { phase: 'ready' })
  const { id } = body(await dispatch('POST', '/cloud-ai/jobs', true))
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 9, reserved: 1 })
  await execute()
  const response = await dispatch('GET', `/cloud-ai/jobs/${id}/audio`)
  assert.equal(response.statusCode, 200)
  assert.deepEqual(Buffer.from(response.body, 'base64'), sample)
  assert.deepEqual(body(await dispatch('GET', '/cloud-ai/balance')), { available: 9, reserved: 0 })
})
