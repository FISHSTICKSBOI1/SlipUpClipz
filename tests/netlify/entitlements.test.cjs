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

function outboxFixture(events, { config = devConfig } = {}) {
  const receipts = new Set()
  const acknowledged = new Set()
  const effects = []
  const calls = []
  const deps = {
    config,
    async readOutbox(query) {
      calls.push(['read', query])
      return { events: events.filter(({ eventId }) => !acknowledged.has(eventId)), nextCursor: 'next-page' }
    },
    async withOutboxReceipt(query, work) {
      calls.push(['withOutboxReceipt', query])
      const { eventId } = query
      if (receipts.has(eventId)) {
        acknowledged.add(eventId)
        return { skipped: true }
      }

      const pendingEffects = []
      calls.push(['callback', eventId])
      const result = await work(Object.freeze({
        async query(operation, values) {
          pendingEffects.push([operation, ...values])
        },
      }))
      effects.push(...pendingEffects)
      receipts.add(eventId)
      acknowledged.add(eventId)
      return { skipped: false, result }
    },
    async applyGrant(tx, event) {
      await tx.query('grant', [event])
    },
    async applyReversal(tx, event, policy) {
      await tx.query('reversal', [event, policy])
    },
  }
  return { deps, receipts, acknowledged, effects, calls }
}

test('polls as entitlements, handles both event types and deduplicates a repeated delivery', async () => {
  const { deps, effects, calls } = outboxFixture([grant, grant, reversal])

  assert.deepEqual(await consumeEntitlementOutbox(deps, { cursor: 'start', limit: 12 }), {
    nextCursor: 'next-page', processed: 2, duplicates: 1, skipped: 0, acknowledged: 3,
  })
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
  assert.deepEqual(calls, [
    ['read', { consumer: 'entitlements', cursor: 'start', limit: 12 }],
    ['withOutboxReceipt', { consumer: 'entitlements', eventId: grant.eventId }],
    ['callback', grant.eventId],
    ['withOutboxReceipt', { consumer: 'entitlements', eventId: grant.eventId }],
    ['withOutboxReceipt', { consumer: 'entitlements', eventId: reversal.eventId }],
    ['callback', reversal.eventId],
  ])
})

test('passes the injected debt policy to reversal processing', async () => {
  const { deps, effects } = outboxFixture([reversal], { config: { reversalPolicy: 'debt' } })

  await consumeEntitlementOutbox(deps)

  assert.deepEqual(effects, [['reversal', reversal, 'debt']])
})

test('surfaces a callback failure, rolls back without acknowledging, and processes redelivery once', async () => {
  const { deps, effects, receipts, acknowledged } = outboxFixture([grant])
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    throw Error('grant callback failed')
  }

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.equal(receipts.size, 0)
  assert.equal(acknowledged.size, 0)
  assert.deepEqual(effects, [])

  deps.applyGrant = applyGrant
  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 1, duplicates: 0, skipped: 0, acknowledged: 1,
  })
  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 0, duplicates: 0, skipped: 0, acknowledged: 0,
  })
  assert.deepEqual(receipts, new Set([grant.eventId]))
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.deepEqual(effects, [['grant', grant]])
})

test('replay acknowledges an existing receipt without invoking the callback', async () => {
  const { deps, receipts, acknowledged, effects, calls } = outboxFixture([grant])

  await consumeEntitlementOutbox(deps)
  assert.equal(receipts.has(grant.eventId), true)
  acknowledged.delete(grant.eventId)

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 0, duplicates: 1, skipped: 0, acknowledged: 1,
  })
  assert.equal(acknowledged.has(grant.eventId), true)
  assert.deepEqual(calls.filter(([operation]) => operation === 'callback'), [['callback', grant.eventId]])
  assert.deepEqual(effects, [['grant', grant]])
})

test('rejects when the receipt port returns no result', async () => {
  const { deps, acknowledged } = outboxFixture([grant])
  deps.withOutboxReceipt = async () => undefined

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.equal(acknowledged.size, 0)
})

test('records a receipt and skips credit processing for an unknown event', async () => {
  const event = { eventId: 'event-unknown', type: 'data.deleted', occurredAt, payload: { accountId } }
  const { deps, receipts, acknowledged, effects } = outboxFixture([event])

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    nextCursor: 'next-page', processed: 0, duplicates: 0, skipped: 1, acknowledged: 1,
  })
  assert.deepEqual(receipts, new Set([event.eventId]))
  assert.deepEqual(acknowledged, new Set([event.eventId]))
  assert.deepEqual(effects, [])
})

test('requires an explicit reversal policy before acknowledging a reversal', async () => {
  const { deps, effects, receipts, acknowledged } = outboxFixture([reversal], { config: {} })

  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_processing_failed' })
  assert.deepEqual(effects, [])
  assert.equal(receipts.size, 0)
  assert.equal(acknowledged.size, 0)
})

const localEnv = {
  NODE_ENV: 'development',
  CONTEXT: 'dev',
  CLOUD_AI_ENABLED: 'false',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/credits',
}
const sku = 'dev-seed'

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
    assert.match(purchaseEventId, /^dev:seed_[0-9a-f]{48}$/)
    assert.ok(Number.isSafeInteger(occurredAt))
    assert.deepEqual(request, { accountId, sku: 'dev-seed', source: 'dev', credits: devConfig.skuCredits[sku] })
  })
}

test('dev grant refuses an SKU absent from the injected map', async (t) => {
  const grantCredits = t.mock.fn()

  await assert.rejects(grantDevCredits({ accountId, sku }, {
    grantCredits, config: { skuCredits: {} }, env: localEnv,
  }), { message: 'entitlements_dev_grant_invalid_sku' })
  assert.equal(grantCredits.mock.callCount(), 0)
})

test('dev grant refuses a different SKU even when the injected map contains it', async (t) => {
  const grantCredits = t.mock.fn()

  await assert.rejects(grantDevCredits({ accountId, sku: 'other-pack' }, {
    grantCredits, config: { skuCredits: { 'other-pack': 10 } }, env: localEnv,
  }), { message: 'entitlements_dev_grant_invalid_sku' })
  assert.equal(grantCredits.mock.callCount(), 0)
})
