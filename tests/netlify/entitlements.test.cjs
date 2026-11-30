'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { consumeEntitlementOutbox, getEntitlement } = require('../../netlify/lib/entitlements/index.cjs')
const { grantDevCredits } = require('../../netlify/lib/entitlements/dev-grant.cjs')
const devConfig = require('../../netlify/lib/entitlements/dev-fixture.cjs')

const accountId = 'test-account'
const occurredAt = '2026-11-30T00:00:00.000Z'
const purchaseEventId = 'stripe:test-purchase'
const grant = {
  eventId: 'event-grant',
  type: 'credits.granted',
  occurredAt,
  payload: { accountId, purchaseEventId, grantId: 'test-grant', credits: 10 },
}
const reversal = {
  eventId: 'event-reversal',
  type: 'credits.reversed',
  occurredAt,
  payload: { accountId, purchaseEventId, reversalId: 'test-reversal', reason: 'refund', credits: 10 },
}

for (const { name, available, pro, allowed } of [
  { name: 'Free with credits', available: 3, pro: false, allowed: true },
  { name: 'Pro with zero credits', available: 0, pro: true, allowed: false },
  { name: 'Pro with credits', available: 1, pro: true, allowed: true },
  { name: 'Pro with credit debt', available: -2, pro: true, allowed: false },
]) {
  test(`entitlement for ${name}`, async () => {
    const entitlement = await getEntitlement(accountId, {
      readBalance: async (query) => {
        assert.deepEqual(query, { accountId })
        return { available, reserved: 7 }
      },
      readPro: async (query) => {
        assert.deepEqual(query, { accountId })
        return pro
      },
    })
    assert.deepEqual(entitlement, { accountId, cloudAi: { allowed, creditBalance: available }, pro })
  })
}

function outboxFixture(events, { beforeCommit, onAck, config = devConfig } = {}) {
  const receipts = new Set()
  const effects = []
  const calls = []
  const deps = {
    config,
    async readOutbox(query) {
      calls.push(['read', query])
      return { events, nextCursor: 'next-page' }
    },
    async transactEvent(eventId, work) {
      let processed = false
      const pendingEffects = []
      const result = await work({
        hasProcessed: async () => receipts.has(eventId),
        applyGrant: async (event) => { pendingEffects.push(['grant', event]) },
        applyReversal: async (event, policy) => { pendingEffects.push(['reversal', event, policy]) },
        markProcessed: async () => { processed = true },
      })
      await beforeCommit?.()
      if (processed) {
        receipts.add(eventId)
        effects.push(...pendingEffects)
        calls.push(['commit', eventId])
      }
      return result
    },
    async ackOutbox(query) {
      await onAck?.(query)
      calls.push(['ack', query])
    },
  }
  return { deps, receipts, effects, calls }
}

test('polls as entitlements, handles both event types and deduplicates a repeated delivery', async () => {
  const { deps, effects, calls } = outboxFixture([grant, grant, reversal])

  assert.deepEqual(await consumeEntitlementOutbox(deps, { cursor: 'start', limit: 12 }), {
    nextCursor: 'next-page', processed: 2, duplicates: 1, skipped: 0, acknowledged: 2,
  })
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
  assert.deepEqual(calls, [
    ['read', { consumer: 'entitlements', cursor: 'start', limit: 12 }],
    ['commit', grant.eventId],
    ['ack', { consumer: 'entitlements', eventId: grant.eventId }],
    ['commit', reversal.eventId],
    ['ack', { consumer: 'entitlements', eventId: reversal.eventId }],
  ])
})

test('passes the injected debt policy to reversal processing', async () => {
  const { deps, effects } = outboxFixture([reversal], { config: { reversalPolicy: 'debt' } })

  await consumeEntitlementOutbox(deps)

  assert.deepEqual(effects, [['reversal', reversal, 'debt']])
})

test('leaves a failed event unacknowledged and retries it after rollback', async () => {
  let failed = true
  const { deps, effects, receipts, calls } = outboxFixture([grant, reversal], {
    beforeCommit() {
      if (failed) throw Error(`commit failure for ${accountId}`)
    },
  })

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.equal(receipts.size, 0)
  assert.deepEqual(effects, [])
  assert.deepEqual(calls, [['read', { consumer: 'entitlements', cursor: null, limit: 100 }]])

  failed = false
  const result = await consumeEntitlementOutbox(deps)
  assert.equal(result.processed, 2)
  assert.equal(result.acknowledged, 2)
})

test('uses the committed event receipt on a later poll after acknowledgement fails', async () => {
  let ackFails = true
  const { deps, receipts, effects } = outboxFixture([grant], {
    onAck() {
      assert.equal(receipts.has(grant.eventId), true)
      if (ackFails) throw Error('outbox unavailable')
    },
  })

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_ack_failed' })
  ackFails = false
  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 0, duplicates: 1, skipped: 0, acknowledged: 1,
  })
  assert.deepEqual(effects, [['grant', grant]])
})

test('leaves the event unacknowledged when the transaction returns no processing result', async () => {
  const { deps, calls } = outboxFixture([grant])
  deps.transactEvent = async () => undefined

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.equal(calls.length, 1)
})

test('skips and acknowledges an unknown event without invoking credit processing', async () => {
  const event = { eventId: 'event-unknown', type: 'data.deleted', occurredAt, payload: { accountId } }
  const { deps, calls } = outboxFixture([event])
  delete deps.transactEvent
  delete deps.config

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 0, duplicates: 0, skipped: 1, acknowledged: 1,
  })
  assert.deepEqual(calls.at(-1), ['ack', { consumer: 'entitlements', eventId: event.eventId }])
})

test('requires an explicit reversal policy before acknowledging a reversal', async () => {
  const { deps, effects, calls } = outboxFixture([reversal], { config: {} })

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.deepEqual(effects, [])
  assert.equal(calls.length, 1)
})

const localEnv = {
  NODE_ENV: 'development',
  CONTEXT: 'dev',
  CLOUD_AI_ENABLED: 'false',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/credits',
}
const sku = 'dev-credit-pack'

for (const [name, overrides] of [
  ['production NODE_ENV', { NODE_ENV: 'production' }],
  ['production CONTEXT', { CONTEXT: 'production' }],
  ['Cloud AI enabled', { CLOUD_AI_ENABLED: 'true' }],
  ['invalid Cloud AI flag', { CLOUD_AI_ENABLED: 'FALSE' }],
  ['remote host', { DATABASE_URL: 'postgresql://localhost@db.example.test/credits' }],
  ['remote host override', { DATABASE_URL: 'postgresql://localhost/credits?%68ost=db.example.test' }],
  ['remote host address override', { DATABASE_URL: 'postgresql://localhost/credits?hostaddr=192.0.2.1' }],
  ['malformed URL', { DATABASE_URL: 'postgresql://[::1/credits' }],
  ['malformed URL credentials', { DATABASE_URL: 'postgresql://user:%zz@localhost/credits' }],
  ['missing NODE_ENV', { NODE_ENV: undefined }],
  ['missing CONTEXT', { CONTEXT: undefined }],
  ['missing Cloud AI flag', { CLOUD_AI_ENABLED: undefined }],
  ['missing database URL', { DATABASE_URL: undefined }],
]) {
  test(`dev grant refuses ${name}`, async (t) => {
    const grantCredits = t.mock.fn()

    await assert.rejects(grantDevCredits({ accountId, sku }, {
      grantCredits, config: devConfig, env: { ...localEnv, ...overrides },
    }), { message: 'entitlements_dev_grant_disabled' })
    assert.equal(grantCredits.mock.callCount(), 0)
  })
}

for (const host of ['localhost', '127.0.0.1', '[::1]']) {
  test(`dev grant injects fixture credits and a synthetic purchase on ${host}`, async (t) => {
    const grantResult = { grantId: 'dev-grant', duplicate: false }
    const grantCredits = t.mock.fn(async () => grantResult)

    const result = await grantDevCredits({ accountId, sku }, {
      grantCredits,
      config: devConfig,
      env: { ...localEnv, DATABASE_URL: `postgres://user:pass@${host}:5432/credits?sslmode=disable` },
    })

    assert.deepEqual(result, grantResult)
    assert.equal(grantCredits.mock.callCount(), 1)
    const [{ purchaseEventId, occurredAt, ...request }] = grantCredits.mock.calls[0].arguments
    assert.match(purchaseEventId, /^dev:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(new Date(occurredAt).toISOString(), occurredAt)
    assert.deepEqual(request, { accountId, sku, source: 'dev', credits: devConfig.skuCredits[sku] })
  })
}

test('dev grant refuses an SKU absent from the injected map', async (t) => {
  const grantCredits = t.mock.fn()

  await assert.rejects(grantDevCredits({ accountId, sku: 'unconfigured-pack' }, {
    grantCredits, config: devConfig, env: localEnv,
  }), { message: 'entitlements_dev_grant_invalid_sku' })
  assert.equal(grantCredits.mock.callCount(), 0)
})
