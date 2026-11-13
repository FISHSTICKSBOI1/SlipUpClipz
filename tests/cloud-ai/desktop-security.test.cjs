'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
const { createServer } = require('node:https')
const { readFile, readdir, mkdtemp, rm, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { createCloudAiClient } = require('../../electron/cloudAiClient.ts')
const { createCloudAiHttps } = require('../../electron/cloudAiHttps.ts')
const { createCloudRecovery } = require('../../electron/cloudAiRecovery.ts')
const { registerCloudAiIpc } = require('../../electron/cloudAiIpc.ts')
const { cloudAiBridge } = require('../../electron/cloudAiBridge.ts')
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture, wav, deferred } = require('./fixtures.cjs')

function testEncryption() {
  const key = randomBytes(32)
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      const bytes = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), bytes])
    },
    decryptString(bytes) {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

async function harness(t) {
  const f = await fixture()
  await f.purchase()
  const dir = await mkdtemp(join(tmpdir(), 'slipup-cloud-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const encryption = testEncryption()
  const handler = createCloudHandler({ enabled: true, service: f.service })
  const calls = []
  const request = async args => {
    calls.push({ method: args.method, path: args.path, body: args.body })
    const reply = await handler({ path: args.path, httpMethod: args.method, headers: args.headers, body: args.body })
    return new Response(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body,
      { status: reply.statusCode, headers: reply.headers })
  }
  const session = { account: 'alice', token: 'alice-token', expiresAt: Date.now() + 60_000 }
  let sequence = 0
  const start = (overrides = {}) => createCloudAiClient({
    enabled: true, session: () => session, request, recovery: createCloudRecovery(dir, encryption),
    async authorizeReference(_session, sha256) {
      const { referenceId, consentId } = await f.request(String(++sequence))
      f.references.delete(referenceId)
      return { referenceId, consentId, sha256, expiresAt: Date.now() + 60_000 }
    },
    async stageReference(_session, grant, audio) {
      f.references.set(grant.referenceId, { owner: 'alice', wav: Buffer.from(audio) })
    },
    async releaseUnclaimed(_session, grant) {
      f.references.delete(grant.referenceId)
    },
    ...overrides,
  })
  return { f, dir, calls, start, session, request, encryption, handler,
    input: { consent: true, audioWav: wav(), text: 'Recovery target.', refText: 'Recovery reference.' } }
}

test('durable retry requires the original account and explicit action, and does not stage again', async t => {
  const h = await harness(t)
  const original = h.start({
    async request(args) {
      await h.request(args)
      throw new Error('lost response')
    },
  })
  await assert.rejects(original.submit(h.input), { code: 'submission_unconfirmed' })
  const [name] = await readdir(h.dir)
  const bytes = await readFile(join(h.dir, name))
  assert.equal(bytes.includes(Buffer.from('Recovery reference.')), false)
  assert.equal(bytes.includes(Buffer.from('alice-token')), false)
  const stored = JSON.parse(h.encryption.decryptString(bytes))
  assert.equal(stored.entry.body, h.calls[0].body)
  assert.deepEqual(Object.keys(stored.entry), ['body'])
  const restarted = h.start({ stageReference: () => assert.fail('must not upload during recovery') })
  const before = h.calls.length
  assert.deepEqual(await restarted.recover(), { state: 'submission_unconfirmed' })
  h.session.expiresAt = 0
  await assert.rejects(restarted.recover(true), { code: 'unauthenticated' })
  h.session.expiresAt = Date.now() + 60_000
  Object.assign(h.session, { account: 'bob', token: 'bob-token' })
  assert.deepEqual(await restarted.recover(true), { state: 'none' })
  assert.equal(h.calls.length, before)
  Object.assign(h.session, { account: 'alice', token: 'alice-token' })
  await assert.rejects(restarted.submit(h.input), { code: 'cloud_recovery_required' })
  const recovered = await restarted.recover(true)
  assert.equal(recovered.job.status, 'queued')
  assert.equal(h.calls.at(-1).body, h.calls[0].body)
  assert.equal(h.f.repository.snapshot().jobs.size, 1)
  assert.deepEqual(await restarted.balance(), { available: 9, reserved: 1 })
})

test('recovery resumes a persisted cancellation without a second release or submission', async t => {
  const h = await harness(t)
  const client = h.start({
    async request(args) {
      const response = await h.request(args)
      if (args.method === 'DELETE') throw new Error('lost cancellation reply')
      return response
    },
  })
  const { id } = await client.submit(h.input)
  assert.equal((await h.start().recover()).job.id, id)
  assert.equal(h.calls.at(-1).method, 'GET')
  await assert.rejects(client.cancel(id), { code: 'cloud_unavailable' })
  const restarted = h.start()
  assert.equal((await restarted.recover()).job.status, 'cancelled')
  assert.deepEqual(await restarted.recover(), { state: 'none' })
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1)
  assert.equal(h.f.repository.snapshot().ledger.filter(entry => entry.kind === 'release').length, 1)
  assert.equal(h.f.references.size, 0)
})

test('a completed result can be recovered and explicitly dismissed, while an active job cannot', async t => {
  const h = await harness(t)
  const { id } = await h.start().submit(h.input)
  const restarted = h.start()
  await assert.rejects(restarted.forgetCompleted(id), { code: 'cloud_job_active' })
  await h.f.service.runJob(id)
  assert.equal((await restarted.recover()).job.chargedCredits, 1)
  assert.deepEqual(await restarted.audio(id), wav())
  await restarted.forgetCompleted(id)
  assert.deepEqual(await restarted.recover(), { state: 'none' })
})

test('unavailable journal encryption fails closed before staging', async t => {
  const h = await harness(t)
  const client = h.start({
    recovery: createCloudRecovery(h.dir, { ...h.encryption, isEncryptionAvailable: () => false }),
    stageReference: () => assert.fail('must not stage without recovery'),
  })
  await assert.rejects(client.submit(h.input), { code: 'recovery_unavailable' })
  assert.equal(h.calls.length, 0)
})

test('a damaged journal fails closed after restart', async t => {
  const h = await harness(t)
  await h.start().submit(h.input)
  const [name] = await readdir(h.dir)
  await writeFile(join(h.dir, name), Buffer.from('corrupt'))
  const restarted = h.start({ stageReference: () => assert.fail('must not stage with an unreadable journal') })
  await assert.rejects(restarted.recover(true), { code: 'recovery_unavailable' })
  await assert.rejects(restarted.submit(h.input), { code: 'recovery_unavailable' })
  assert.equal(h.calls.length, 1)
})

test('IPC rejects wrong windows, subframes, navigations, extra fields and arbitrary routes', async t => {
  const h = await harness(t)
  const handles = new Map()
  const frame = { url: 'file:///app/index.html#/clips' }
  const sender = { mainFrame: frame }
  const config = { expectedDocument: 'file:///app/index.html', getSender: () => sender, client: h.start() }
  const handle = (channel, operation) => handles.set(channel, operation)
  registerCloudAiIpc(handle, config)
  assert.equal(handles.size, 0)
  registerCloudAiIpc(handle, { ...config, enabled: true })
  const balance = handles.get('cloud-ai:balance')
  for (const event of [
    { sender: { mainFrame: frame }, senderFrame: frame },
    { sender, senderFrame: { ...frame } },
    { sender, senderFrame: null },
  ]) {
    assert.deepEqual(await balance(event), { ok: false, error: 'unauthorized_sender' })
  }
  frame.url = 'file:///app/other.html'
  assert.deepEqual(await balance({ sender, senderFrame: frame }), { ok: false, error: 'unauthorized_sender' })
  assert.equal(h.calls.length, 0)
  frame.url = 'file:///app/index.html#/clips'
  const bridge = cloudAiBridge((channel, ...args) => handles.get(channel)({ sender, senderFrame: frame }, ...args))
  assert.equal(bridge.invoke, undefined)
  assert.deepEqual(await bridge.submit({ ...h.input, token: 'forged' }), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await bridge.status('../balance'), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await bridge.submit({ ...h.input, consent: false }), { ok: false, error: 'invalid_request' })
  assert.deepEqual(await bridge.balance(), { ok: true, value: { available: 10, reserved: 0 } })
  const submitted = await bridge.submit(h.input)
  assert.equal(submitted.ok, true)
  assert.equal((await bridge.cancel(submitted.value.id)).value.status, 'cancelled')
})

test('navigation during an IPC request suppresses its eventual result', async t => {
  const h = await harness(t)
  const waiting = deferred(), entered = deferred()
  const frame = { url: 'file:///app/index.html' }
  const sender = { mainFrame: frame }
  let balance
  registerCloudAiIpc((channel, callback) => { if (channel === 'cloud-ai:balance') balance = callback }, {
    enabled: true, expectedDocument: frame.url, getSender: () => sender,
    client: h.start({ async request(args) { entered.resolve(); await waiting.promise; return h.request(args) } }),
  })
  const pending = balance({ sender, senderFrame: frame })
  await entered.promise
  frame.url = 'https://untrusted.invalid/'
  waiting.resolve()
  assert.deepEqual(await pending, { ok: false, error: 'unauthorized_sender' })
})

test('HTTPS validates trust, keeps redirects closed, and sends only existing authenticated routes', async t => {
  const h = await harness(t)
  const key = await readFile(join(__dirname, 'tls-fixtures/localhost-key.pem'))
  const cert = await readFile(join(__dirname, 'tls-fixtures/localhost-cert.pem'))
  const seen = []
  const server = createServer({ key, cert }, async (req, res) => {
    seen.push(req.url)
    if (req.url === '/cloud-ai/jobs/redirect') {
      res.writeHead(307, { Location: '/unexpected' }).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const reply = await h.handler({ path: req.url, httpMethod: req.method, headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8') })
    res.writeHead(reply.statusCode, reply.headers)
    res.end(reply.isBase64Encoded ? Buffer.from(reply.body, 'base64') : reply.body)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const origin = `https://127.0.0.1:${server.address().port}`
  assert.throws(() => createCloudAiHttps(origin.replace('https:', 'http:')), { code: 'invalid_cloud_origin' })
  assert.throws(() => createCloudAiHttps(origin + '/arbitrary'), { code: 'invalid_cloud_origin' })
  await assert.rejects(h.start({ request: createCloudAiHttps(origin) }).balance(), { code: 'cloud_unavailable' })
  const request = createCloudAiHttps(origin, cert.toString())
  const client = h.start({ request })
  await assert.rejects(request({ path: '//untrusted.invalid/cloud-ai/balance', method: 'GET',
    headers: { authorization: 'Bearer alice-token' }, signal: AbortSignal.timeout(500) }),
  { code: 'invalid_cloud_route' })
  h.session.token = 'wrong-token'
  await assert.rejects(client.balance(), { status: 401 })
  h.session.token = 'alice-token'
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  await assert.rejects(client.status('redirect'), { code: 'cloud_unavailable' })
  assert.equal(seen.includes('/unexpected'), false)
  const { id } = await client.submit(h.input)
  await h.f.service.runJob(id)
  assert.deepEqual(await client.audio(id), wav())
})
