import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = readFileSync(new URL('../src/components/cloud/window.html', import.meta.url), 'utf8')
const script = readFileSync(new URL('../src/components/cloud/window.js', import.meta.url), 'utf8')
const signedIn = { ok: true, value: { signedIn: true, consentText: 'Consent fixture' } }
const balance = { ok: true, value: { available: 1, reserved: 0 } }
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

async function renderCloud(cloudAI: Record<string, (...args: never[]) => Promise<unknown>>) {
  const elements = new Map(Array.from(html.matchAll(/<[^>]+ id="([^"]+)"[^>]*>/g), ([tag, id]) => {
    const events = new Map<string, () => void>()
    return [id, {
      hidden: tag.includes(' hidden'), disabled: tag.includes(' disabled'), textContent: '',
      addEventListener: (event: string, handler: () => void) => events.set(event, handler),
      click: () => events.get('click')!(), reset: () => {},
    }]
  }))
  const element = (id: string) => elements.get(id)!
  let scheduled: { callback: () => void; delay: number } | undefined
  runInNewContext(script, {
    window: { cloudAI, addEventListener: () => {} }, document: { getElementById: element }, Date,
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
