'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { createCloudAiRuntimeFromEnv, CloudAiConfigError } = require('../../netlify/lib/cloud-ai/runtime.cjs')

const config = {
  CLOUD_AI_DATABASE_URL: 'postgresql://cloud_ai_app:private-db-example@127.0.0.1:5432/slipupclipz_cloud_ai',
  CLOUD_AI_DB_TLS: 'loopback-only',
  CLOUD_AI_MEDIA_KEY: Buffer.alloc(32, 17).toString('base64'),
}
const identity = { accountId: randomUUID(), scopes: ['cloud-ai:generate'] }
const job = { httpMethod: 'POST', path: '/cloud-ai/jobs', body: JSON.stringify({
  idempotencyKey: randomUUID(), referenceId: randomUUID(), consentId: randomUUID(), text: 'test', refText: 'test',
}) }

test('runtime is lazy and checks only consent revocation before rejecting an unavailable job', async t => {
  const queries = []
  const connections = t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql) { queries.push(sql); return { rows: [] } },
    release() {},
  }))
  const reads = []
  const env = new Proxy(config, { get(values, key) {
    reads.push(key)
    return values[key]
  } })
  const runtime = createCloudAiRuntimeFromEnv(env)
  t.after(() => runtime.close())
  assert.deepEqual(reads, [])
  assert.equal(connections.mock.callCount(), 0)
  for (const event of [{ httpMethod: 'GET', path: '/cloud-ai/capacity' }, { httpMethod: 'POST', path: '/cloud-ai/capacity' }]) {
    const response = await runtime.handleCloudAi(event, identity)
    assert.equal(response.statusCode, 503)
    assert.deepEqual(JSON.parse(response.body), { error: 'capacity_unavailable' })
  }
  assert.equal(connections.mock.callCount(), 0)
  const response = await runtime.handleCloudAi(job, identity)
  assert.equal(response.statusCode,503)
  assert.deepEqual(JSON.parse(response.body),{error:'capacity_unavailable'})
  assert.equal(connections.mock.callCount(),1)
  assert.equal(queries.length,4)
  assert.match(queries[2],/^SELECT 1 FROM cloud_ai.consents/)
  assert.equal(reads.filter(key => key === 'CLOUD_AI_MEDIA_KEY').length, 1)
  assert.equal(reads.includes('CLOUD_AI_ENABLED'), false)
  assert.equal(runtime.close(), runtime.close())
})

test('incomplete and invalid runtime env yields a fixed redacted config error on first call', async () => {
  for (const env of [{}, { ...config, CLOUD_AI_MEDIA_KEY: 'private-media-placeholder' },
    { ...config, CLOUD_AI_DATABASE_URL: config.CLOUD_AI_DATABASE_URL + '?sslmode=disable' },
    { ...config, CLOUD_AI_MEDIA_KEY: undefined }]) {
    const runtime = createCloudAiRuntimeFromEnv(env)
    const check = error => {
      assert.ok(error instanceof CloudAiConfigError)
      assert.equal(error.code, 'cloud_ai_config_invalid')
      assert.equal(error.message, 'Cloud AI configuration is invalid or unavailable.')
      assert.equal(error.cause, undefined)
      return true
    }
    await assert.rejects(runtime.handleCloudAi(job, identity), check)
    await assert.rejects(runtime.resolveAccount('auth0|test'), check)
    await runtime.close()
  }
  const neverUsed = createCloudAiRuntimeFromEnv(new Proxy({}, { get() { assert.fail('close parsed configuration') } }))
  await neverUsed.close()
})

test('runtime graph loads no Salad, pilot, or local-only broker modules', () => {
  const runtimePath = require.resolve('../../netlify/lib/cloud-ai/runtime.cjs')
  execFileSync(process.execPath, ['-e', `
    const assert=require('node:assert/strict')
    const {createCloudAiRuntimeFromEnv}=require(${JSON.stringify(runtimePath)})
    const runtime=createCloudAiRuntimeFromEnv(${JSON.stringify(config)})
    runtime.handleCloudAi({httpMethod:'GET',path:'/cloud-ai/capacity'},${JSON.stringify(identity)}).then(async response=>{
      assert.equal(response.statusCode,503)
      const cloudModules=Object.keys(require.cache).filter(file=>/[\\\\/]cloud-ai[\\\\/]/.test(file))
      assert.equal(cloudModules.some(file=>/salad-|pilot|step[56]-|private-audio-local/.test(file)),false)
      await runtime.close()
    }).catch(error=>{console.error(error);process.exitCode=1})
  `], { windowsHide: true })
})
