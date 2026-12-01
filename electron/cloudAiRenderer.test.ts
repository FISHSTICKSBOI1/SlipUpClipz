import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const html = readFileSync(new URL('../src/components/cloud/window.html', import.meta.url), 'utf8')
const script = readFileSync(new URL('../src/components/cloud/window.js', import.meta.url), 'utf8')
const signedIn = { ok: true, value: { signedIn: true, consentText: 'Consent fixture' } }
const balance = { ok: true, value: { available: 1, reserved: 0 } }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

test('Cloud renderer assets use the desktop bridge and contain no fetch or XMLHttpRequest', () => {
  const root = fileURLToPath(new URL('../src/components/cloud/', import.meta.url))
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    assert.doesNotMatch(readFileSync(path, 'utf8'), /\b(?:fetch|XMLHttpRequest)\b/, path)
  }
  assert.match(script, /\bwindow\.cloudAI\b/)
})

async function renderCloud(cloudAI: Record<string, (...args: never[]) => Promise<unknown>>) {
  const elements = new Map(Array.from(html.matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g), ([tag, id]) => {
    const events = new Map<string, (event: { preventDefault: () => void }) => void>()
    const node = {
      hidden: tag.includes(' hidden'), disabled: tag.includes(' disabled'), textContent: '',
      checked: false, value: '', src: '', href: '',
      addEventListener: (event: string, handler: (args: { preventDefault: () => void }) => void) => events.set(event, handler),
      dispatch: (event: string) => events.get(event)!({ preventDefault: () => {} }),
      click: () => { if (!node.disabled) events.get('click')!({ preventDefault: () => {} }) }, reset: () => {},
      pause: () => {}, load: () => {}, removeAttribute: () => {},
    }
    return [id, node] as const
  }))
  const element = (id: string) => elements.get(id)!
  let scheduled: { callback: () => void; delay: number } | undefined
  runInNewContext(script, {
    window: { cloudAI, addEventListener: () => {} }, document: { getElementById: element }, Date, URL, Blob,
    clearTimeout: () => { scheduled = undefined },
    setTimeout: (callback: () => void, delay: number) => { scheduled = { callback, delay } },
  })
  await flush()
  return { element, scheduled: () => scheduled }
}

test('a rate-limited lookup shows recovery and locks both recovery actions for Retry-After', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 })
  const attempts: boolean[] = []
  const view = await renderCloud({
    status: async () => signedIn, balance: async () => balance,
    recover: async (retry: boolean) => {
      attempts.push(retry)
      return attempts.length === 1 ? { ok: false, error: 'submission_unconfirmed', retryAfterMs: 7000 }
        : { ok: true, value: { state: 'none' } }
    },
  })
  assert.equal(view.element('recovery').hidden, false)
  assert.equal(view.element('lookup').disabled, true)
  assert.equal(view.element('retry').disabled, true)
  assert.equal(view.scheduled()?.delay, 7000)
  t.mock.timers.tick(6999)
  view.element('lookup').click()
  view.element('retry').click()
  await flush()
  assert.deepEqual(attempts, [false])
  t.mock.timers.tick(1)
  view.scheduled()!.callback()
  assert.equal(view.element('lookup').disabled, false)
  assert.equal(view.element('retry').disabled, false)
  view.element('retry').click()
  await flush()
  assert.deepEqual(attempts, [false, true])
})

test('only an unreadable saved sign-in offers the local reset action', async () => {
  const unavailable = await renderCloud({ status: async () => ({ ok: false, error: 'secure_storage_unavailable' }) })
  assert.equal(unavailable.element('reset-saved-sign-in').hidden, true)

  let resets = 0
  const unreadable = await renderCloud({
    status: async () => ({ ok: false, error: 'saved_sign_in_unreadable' }),
    resetSavedSignIn: async () => { resets += 1; return { ok: true, value: null } },
  })
  const reset = unreadable.element('reset-saved-sign-in')
  assert.equal(reset.hidden, false)
  reset.click()
  await flush()
  assert.equal(resets, 1)
  assert.equal(reset.hidden, true)
  assert.equal(unreadable.element('sign-in').disabled, false)
})

test('zero balance and a submission rejected with 402 both show the purchase placeholder', async () => {
  const common = {
    status: async () => signedIn,
    recover: async () => ({ ok: true, value: { state: 'none' } }),
  }
  const zero = await renderCloud({ ...common, balance: async () => ({ ok: true, value: { available: 0, reserved: 1 } }) })
  assert.equal(zero.element('buy').hidden, false)
  assert.equal(zero.element('submit').disabled, true)
  assert.match(zero.element('balance').textContent, /0 available.*1 reserved/)

  const view = await renderCloud({
    ...common, balance: async () => balance,
    pickReference: async () => ({ ok: true, value: { name: 'fixture.wav' } }),
    consent: async () => ({ ok: true, value: { consentId: 'consent' } }),
    submit: async () => ({ ok: false, error: 'insufficient_credits' }),
  })
  assert.equal(view.element('buy').hidden, true)
  view.element('pick').click()
  await flush()
  view.element('attestation').checked = true
  view.element('attestation').dispatch('change')
  assert.equal(view.element('submit').disabled, false)
  view.element('generate').dispatch('submit')
  await flush()
  assert.equal(view.element('buy').hidden, false)
  assert.equal(view.element('submit').disabled, true)
  assert.match(view.element('error').textContent, /prepaid credit/)
})

test('a recovered job polls to completion and exposes playback and a WAV save link', async () => {
  let balanceCalls = 0
  let finishBalance!: (value: typeof balance) => void
  const pendingBalance = new Promise<typeof balance>(resolve => { finishBalance = resolve })
  let audioCalls = 0
  const view = await renderCloud({
    status: async () => signedIn,
    balance: async () => ++balanceCalls === 2 ? pendingBalance : balance,
    recover: async () => ({ ok: true, value: { state: 'job', job: { id: 'job', status: 'queued' } } }),
    job: async (id: string) => ({ ok: true, value: { id, status: 'succeeded' } }),
    audio: async () => {
      audioCalls += 1
      return { ok: true, value: new Uint8Array([1, 2, 3]) }
    },
    forget: async () => ({ ok: true, value: null }),
  })
  assert.equal(view.element('progress').textContent, 'Queued')
  assert.equal(view.element('cancel').hidden, false)
  view.scheduled()!.callback()
  await flush()
  assert.equal(view.element('progress').textContent, 'Audio ready')
  assert.equal(view.element('cancel').hidden, true)
  assert.equal(view.element('save').hidden, true)
  const load = view.element('load-audio')
  assert.equal(load.hidden, false)
  assert.equal(load.disabled, true)
  load.click()
  assert.equal(audioCalls, 0)
  finishBalance(balance)
  await flush()
  assert.equal(load.disabled, false)
  load.click()
  await flush()
  assert.equal(audioCalls, 1)
  assert.equal(view.element('player').hidden, false)
  assert.equal(view.element('save').hidden, false)
  assert.match(view.element('save').href, /^blob:/)
  assert.equal(view.element('player').src, view.element('save').href)
  view.element('new-job').click()
  await flush()
  assert.equal(view.element('save').hidden, true)
  assert.equal(view.element('generate').hidden, false)
})
