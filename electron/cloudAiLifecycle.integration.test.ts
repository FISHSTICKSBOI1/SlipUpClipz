import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloudAiClient, isCloudJobActive, type CloudAccess, type CloudJob, type CloudRequest } from './cloudAiClient.ts'
import { createCloudAiHttps } from './cloudAiHttps.ts'
import type { CloudRecovery, RecoveryEntry } from './cloudAiRecovery.ts'

// Pass the readiness JSON from separate normal and --fail-generation runs of 01's server.
// This test file is outside the Electron runtime import graph.
const lifecycleRoot = resolve('../SlipUpClipz-cloud-lifecycle')
const mintScript = 'tools/desktop-cloud-preview/cloud-ai-dev-server/mint-token.cjs'
const success = process.env.SLIPUP_CLOUD_DESKTOP_DEV_READY
const failure = process.env.SLIPUP_CLOUD_DESKTOP_DEV_FAILURE_READY

async function fixture(ready: string) {
  const { baseUrl, caPath, tokenKeyPath, referencePath } = JSON.parse(ready)
  const origin = new URL(baseUrl)
  assert.ok(origin.hostname === '127.0.0.1' && origin.protocol === 'https:')
  const request = createCloudAiHttps(origin.href, await readFile(caPath, 'utf8'))
  const reference = await readFile(referencePath)
  const signal = new AbortController().signal
  const mint = (): CloudAccess => {
    const token = execFileSync(process.execPath, [mintScript, '--key', tokenKeyPath], {
      cwd: lifecycleRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    }).trim()
    assert.ok(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))
    return { token, signal, account: 'dev|desktop', expiresAt: Date.now() + 890_000 }
  }
  let access = mint()
  let stored: RecoveryEntry | null = null
  const recovery: CloudRecovery = {
    read: async () => stored,
    write: async (_account, entry) => { stored = entry },
    clear: async () => { stored = null },
  }
  const start = (send = request) => createCloudAiClient({
    contract: 'v1.5', enabled: true, consentVersion: 'desktop-integration-test',
    session: async () => access, refresh: async () => (access = mint()), invalidate: () => {},
    request: send, recovery,
  })
  async function send(method: CloudRequest['method'], path: string, body?: string) {
    return request({ path, method, body, signal, headers: { authorization: 'Bearer ' + access.token } })
  }
  return { start, request, send, reference }
}

async function waitForTerminal(client: ReturnType<Awaited<ReturnType<typeof fixture>>['start']>, job: CloudJob) {
  const deadline = Date.now() + 12_000
  while (isCloudJobActive(job) && Date.now() < deadline) {
    await delay(job.retryAfterMs ?? 1000)
    job = await client.status(job.id)
  }
  return job
}

test('pinned loopback backend recovers a lost reply, preserves same-key admission, returns WAV and cancels', {
  skip: !success, timeout: 35_000,
}, async () => {
  const f = await fixture(success!)
  let originalBody: string | undefined
  let lostReply = false
  const client = f.start(async args => {
    const response = await f.request(args)
    if (args.path === '/cloud-ai/jobs' && args.method === 'POST' && !lostReply) {
      assert.equal(response.status, 200)
      originalBody = String(args.body)
      lostReply = true
      await response.body?.cancel()
      throw new Error('Synthetic lost reply')
    }
    return response
  })
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  const { consentId } = await client.consent()
  const input = { consentId, audioWav: f.reference, text: 'Synthetic sample.', refText: 'Synthetic reference.' }
  const original = await client.submit(input)
  assert.ok(lostReply)
  const replay = await f.send('POST', '/cloud-ai/jobs', originalBody)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json() as CloudJob).id, original.id)
  assert.equal((await waitForTerminal(client, original)).status, 'succeeded')
  assert.ok((await client.audio(original.id)).byteLength > 44)
  assert.deepEqual(await client.balance(), { available: 9, reserved: 0 })
  await client.forgetCompleted(original.id)
  const nextConsent = await client.consent()
  const next = await client.submit({ ...input, consentId: nextConsent.consentId })
  assert.equal((await client.cancel(next.id)).status, 'cancelled')
  assert.deepEqual(await client.balance(), { available: 9, reserved: 0 })
  await client.revokeConsent(consentId)
  await client.revokeConsent(nextConsent.consentId)
  const deletion = await client.deleteAccountData()
  assert.ok(deletion.requestId)
  assert.equal((await client.deleteAccountData()).requestId, deletion.requestId)
})

test('pinned loopback --fail-generation releases the reservation and returns no audio', {
  skip: !failure, timeout: 25_000,
}, async () => {
  const f = await fixture(failure!)
  const client = f.start()
  const { consentId } = await client.consent()
  const result = await client.submit({
    consentId, audioWav: f.reference, text: 'Synthetic failure.', refText: 'Synthetic reference.',
  })
  assert.equal((await waitForTerminal(client, result)).status, 'failed')
  assert.deepEqual(await client.balance(), { available: 10, reserved: 0 })
  const audio = await f.send('GET', '/cloud-ai/jobs/' + result.id + '/audio')
  assert.equal(audio.status, 410)
  assert.deepEqual(await audio.json(), { error: 'output_unavailable' })
})
