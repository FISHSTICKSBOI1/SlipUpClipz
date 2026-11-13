const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture } = require('./fixtures.cjs')

test('HTTP boundary is disabled by default and never exposes administrative operations', async () => {
  assert.equal((await createCloudHandler()({})).statusCode, 503)
  const f = await fixture(), handler = createCloudHandler({ service: f.service, enabled: true })
  assert.equal((await handler({ path: '/cloud-ai/balance', httpMethod: 'GET' })).statusCode, 401)
  for (const path of ['/cloud-ai/purchases', '/cloud-ai/run', '/cloud-ai/grant']) {
    assert.equal((await handler({ path, httpMethod: 'POST', headers: { authorization: 'Bearer alice-token' } })).statusCode, 404)
  }
})

test('HTTP submits, polls and downloads without leaking private fields; ownership is checked', async () => {
  const f = await fixture(); await f.purchase()
  const handler = createCloudHandler({ service: f.service, enabled: true })
  const headers = { authorization: 'Bearer alice-token' }
  const response = await handler({ path: '/cloud-ai/jobs', httpMethod: 'POST', headers, body: JSON.stringify(await f.request()) })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.equal(/referenceId|consentId|fingerprint|refText|Hello/.test(response.body), false)
  const { id } = JSON.parse(response.body)
  await f.service.runJob(id)
  assert.equal((await handler({ path: `/cloud-ai/jobs/${id}`, httpMethod: 'GET', headers })).statusCode, 200)
  const audio = await handler({ path: `/cloud-ai/jobs/${id}/audio`, httpMethod: 'GET', headers })
  assert.equal(audio.headers['Content-Type'], 'audio/wav'); assert.equal(audio.isBase64Encoded, true)
  assert.equal((await handler({ path: `/cloud-ai/jobs/${id}/audio`, httpMethod: 'GET', headers: { authorization: 'Bearer bob-token' } })).statusCode, 404)
})

test('HTTP bounds input and redacts unexpected backend errors', async () => {
  const f = await fixture(), handler = createCloudHandler({ service: f.service, enabled: true })
  const event = { path: '/cloud-ai/jobs', httpMethod: 'POST', headers: { authorization: 'Bearer alice-token' } }
  assert.equal((await handler({ ...event, body: '{' })).statusCode, 400)
  assert.equal((await handler({ ...event, body: 'x'.repeat(4097) })).statusCode, 413)
  assert.equal((await handler({ ...event, body: '{}', isBase64Encoded: true })).statusCode, 413)
  const broken = createCloudHandler({ enabled: true, service: { balance() { throw new Error('secret-key/private-voice.wav') } } })
  const response = await broken({ ...event, path: '/cloud-ai/balance', httpMethod: 'GET' })
  assert.equal(response.statusCode, 503); assert.equal(response.body, '{"error":"cloud_unavailable"}')
})
