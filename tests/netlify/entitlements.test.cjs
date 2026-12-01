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

function outboxFixture(events, { config = devConfig, pages } = {}) {
  const receipts = new Set()
  const acknowledged = new Set()
  const effects = []
  const calls = []
  const alerts = []
  const delays = []
  const deps = {
    config,
    async alert(alert) {
      alerts.push(alert)
    },
    async sleep(delay) {
      delays.push(delay)
    },
    async readOutbox(query) {
      calls.push(['read', query])
      const page = pages?.get(query.cursor) ?? { events, nextCursor: null }
      return { ...page, events: page.events.filter(({ eventId }) => !acknowledged.has(eventId)) }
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
  return { deps, receipts, acknowledged, effects, calls, alerts, delays }
}

test('polls as entitlements, handles both event types and deduplicates a repeated delivery', async () => {
  const { deps, effects, calls } = outboxFixture([grant, grant, reversal])

  assert.deepEqual(await consumeEntitlementOutbox(deps, { cursor: 'start', limit: 12 }), {
    processed: 2, duplicates: 1, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 3,
  })
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
  assert.deepEqual(calls, [
    ['read', { consumer: 'entitlements', cursor: null, limit: 12 }],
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

test('retries a stuck grant, rolls back each attempt, and alerts once while continuing the poll', async () => {
  const otherReversal = {
    ...reversal,
    eventId: 'event-other-reversal',
    payload: { ...reversal.payload, purchaseEventId: 'stripe:other-purchase' },
  }
  const pages = new Map([
    [null, { events: [grant, otherReversal], nextCursor: 'next-page' }],
    ['next-page', { events: [grant, reversal], nextCursor: null }],
  ])
  const { deps, effects, receipts, acknowledged, calls, alerts, delays } = outboxFixture([], {
    config: { ...devConfig, maxAttemptsPerRun: 4 }, pages,
  })
  const applyGrant = deps.applyGrant
  deps.backoff = (retry) => 5 * 2 ** retry
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    throw Error('grant callback failed')
  }

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 1, duplicates: 0, skipped: 0, failed: 4, stuck: 1, deferred: 1, acknowledged: 1,
  })
  assert.deepEqual(calls.filter(([operation]) => operation === 'callback').map(([, id]) => id), [
    grant.eventId, grant.eventId, grant.eventId, grant.eventId, otherReversal.eventId,
  ])
  assert.deepEqual(calls.filter(([operation]) => operation === 'read').map(([, query]) => query.cursor), [null, 'next-page'])
  assert.deepEqual(delays, [5, 10, 20])
  assert.deepEqual(alerts, [{ code: 'entitlements_outbox_stuck', consumer: 'entitlements', eventId: grant.eventId }])
  assert.deepEqual(receipts, new Set([otherReversal.eventId]))
  assert.deepEqual(acknowledged, new Set([otherReversal.eventId]))
  assert.deepEqual(effects, [['reversal', otherReversal, 'clamp']])

  deps.applyGrant = applyGrant
  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 2, duplicates: 0, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 2,
  })
})

test('commits a transient failure on the second attempt without alerting', async () => {
  const { deps, alerts, delays, effects, acknowledged } = outboxFixture([grant])
  const applyGrant = deps.applyGrant
  let attempts = 0
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    if (++attempts === 1) throw Error('transient grant failure')
  }
  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 1, duplicates: 0, skipped: 0, failed: 1, stuck: 0, deferred: 0, acknowledged: 1,
  })
  assert.equal(attempts, 2)
  assert.deepEqual(alerts, [])
  assert.deepEqual(delays, [100])
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.deepEqual(effects, [['grant', grant]])
})

test('continues to process the next page when alert delivery throws', async () => {
  const laterGrant = {
    ...grant,
    eventId: 'event-later-grant',
    payload: { ...grant.payload, purchaseEventId: 'stripe:later-purchase' },
  }
  const pages = new Map([
    [null, { events: [grant], nextCursor: 'next-page' }],
    ['next-page', { events: [laterGrant], nextCursor: 'beyond-cap' }],
  ])
  const { deps, effects, acknowledged, calls, delays } = outboxFixture([], { pages })
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    if (event === grant) throw Error('grant failed')
    await applyGrant(tx, event)
  }
  deps.alert = async () => { throw Error('alert failed') }

  assert.deepEqual(await consumeEntitlementOutbox(deps, { maxPages: 2 }), {
    processed: 1, duplicates: 0, skipped: 0, failed: 3, stuck: 1, deferred: 0, acknowledged: 1,
  })
  assert.deepEqual(delays, [100, 200])
  assert.deepEqual(calls.filter(([operation]) => operation === 'read').map(([, query]) => query.cursor), [null, 'next-page'])
  assert.deepEqual(acknowledged, new Set([laterGrant.eventId]))
  assert.deepEqual(effects, [['grant', laterGrant]])
})

test('rolls back without a receipt or acknowledgement and processes redelivery in the second poll', async () => {
  const { deps, effects, receipts, acknowledged, calls } = outboxFixture([grant], {
    config: { ...devConfig, maxAttemptsPerRun: 1 },
  })
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    throw Error('grant failed after writing')
  }

  assert.equal((await consumeEntitlementOutbox(deps)).stuck, 1)
  assert.equal(receipts.has(grant.eventId), false)
  assert.equal(acknowledged.has(grant.eventId), false)
  assert.deepEqual(effects, [])

  deps.applyGrant = applyGrant
  assert.equal((await consumeEntitlementOutbox(deps)).processed, 1)
  assert.deepEqual(receipts, new Set([grant.eventId]))
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.deepEqual(effects, [['grant', grant]])
  assert.deepEqual(calls.filter(([operation]) => operation === 'callback'), [
    ['callback', grant.eventId], ['callback', grant.eventId],
  ])
})

test('processes a later unrelated event in the same poll as a stuck grant', async () => {
  const laterGrant = {
    ...grant,
    eventId: 'event-unrelated-grant',
    payload: { ...grant.payload, purchaseEventId: 'stripe:unrelated' },
  }
  const { deps, effects, acknowledged } = outboxFixture([grant, laterGrant])
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    if (event === grant) throw Error('grant failed')
    await applyGrant(tx, event)
  }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.stuck, 1)
  assert.equal(counts.processed, 1)
  assert.deepEqual(acknowledged, new Set([laterGrant.eventId]))
  assert.deepEqual(effects, [['grant', laterGrant]])
})

test('defers the reversal of a grant that got stuck in the same poll', async () => {
  const { deps, calls, acknowledged } = outboxFixture([grant, reversal])
  deps.applyGrant = async () => { throw Error('grant failed') }

  assert.equal((await consumeEntitlementOutbox(deps)).deferred, 1)
  assert.equal(acknowledged.has(reversal.eventId), false)
  assert.equal(calls.some(([operation, query]) =>
    operation === 'withOutboxReceipt' && query.eventId === reversal.eventId), false)
})

test('processes the reversal of a grant that succeeded on retry in the same poll', async () => {
  const { deps, effects, acknowledged } = outboxFixture([grant, reversal])
  const applyGrant = deps.applyGrant
  let attempts = 0
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    if (++attempts === 1) throw Error('transient grant failure')
  }

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 2, duplicates: 0, skipped: 0, failed: 1, stuck: 0, deferred: 0, acknowledged: 2,
  })
  assert.deepEqual(acknowledged, new Set([grant.eventId, reversal.eventId]))
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
})

test('sends exactly the stuck event alert payload', async () => {
  const { deps, alerts } = outboxFixture([grant])
  deps.applyGrant = async () => { throw Error('grant failed') }

  await consumeEntitlementOutbox(deps)
  assert.deepEqual(alerts, [
    { code: 'entitlements_outbox_stuck', consumer: 'entitlements', eventId: grant.eventId },
  ])
})

test('bounds reads and receipt attempts when pending events span more than maxPages', async () => {
  const maxPages = 3
  const limit = 5
  const maxAttemptsPerRun = 2
  const pages = new Map()
  for (let page = 0; page < maxPages + 4; page++) {
    pages.set(page === 0 ? null : String(page), {
      events: Array.from({ length: limit }, (_, index) => ({
        ...grant, eventId: `event-${page}-${index}`,
      })),
      nextCursor: page === maxPages + 3 ? null : String(page + 1),
    })
  }
  const { deps, calls } = outboxFixture([], { pages })
  deps.applyGrant = async () => { throw Error('grant failed') }

  await consumeEntitlementOutbox(deps, { maxPages, limit, maxAttemptsPerRun })
  assert.equal(calls.filter(([operation]) => operation === 'read').length, maxPages)
  assert.equal(calls.filter(([operation]) => operation === 'withOutboxReceipt').length,
    maxPages * limit * maxAttemptsPerRun)
})

test('requires a callable alert before reading the outbox', async () => {
  const { deps, calls } = outboxFixture([grant])
  delete deps.alert
  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_invalid_config' })
  deps.alert = {}
  await assert.rejects(consumeEntitlementOutbox(deps), { message: 'entitlements_outbox_invalid_config' })
  assert.deepEqual(calls, [])
})

test('wall-time budget stops before a new event attempt and leaves unreached events unacknowledged', async () => {
  const { deps, acknowledged, receipts, effects } = outboxFixture([grant, reversal])
  let time = 1000
  deps.now = () => time
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    time += 11
  }

  assert.deepEqual(await consumeEntitlementOutbox(deps, { wallTimeBudgetMs: 10 }), {
    processed: 1, duplicates: 0, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 1,
    budgetExhausted: true,
  })
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.deepEqual(receipts, new Set([grant.eventId]))
  assert.deepEqual(effects, [['grant', grant]])
  assert.equal((await consumeEntitlementOutbox(deps)).processed, 1)
  assert.equal(acknowledged.has(reversal.eventId), true)
})

test('wall-time budget accounts for the next backoff before waiting or retrying', async () => {
  const { deps, acknowledged, receipts, effects, alerts, delays } = outboxFixture([grant, reversal])
  deps.now = () => 0
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    throw Error('grant failed after writing')
  }

  assert.deepEqual(await consumeEntitlementOutbox(deps, { wallTimeBudgetMs: 99 }), {
    processed: 0, duplicates: 0, skipped: 0, failed: 1, stuck: 0, deferred: 0, acknowledged: 0,
    budgetExhausted: true,
  })
  assert.equal(acknowledged.size, 0)
  assert.equal(receipts.size, 0)
  assert.deepEqual(effects, [])
  assert.deepEqual(alerts, [])
  assert.deepEqual(delays, [])
})

test('wall-time budget stops before the next page read', async () => {
  const { deps, calls } = outboxFixture([], {
    pages: new Map([[null, { events: [], nextCursor: 'next-page' }]]),
  })
  let time = 0
  deps.now = () => time
  const readOutbox = deps.readOutbox
  deps.readOutbox = async (query) => {
    time += 20_001
    return readOutbox(query)
  }

  assert.equal((await consumeEntitlementOutbox(deps)).budgetExhausted, true)
  assert.deepEqual(calls, [['read', { consumer: 'entitlements', cursor: null, limit: 100 }]])
})

test('caps retry backoff at maxBackoffMs', async () => {
  const { deps, delays } = outboxFixture([grant])
  let time = 0
  deps.now = () => time
  const sleep = deps.sleep
  deps.sleep = async (delay) => {
    time += delay
    await sleep(delay)
  }
  deps.backoff = (retry) => [10, 1_000][retry]
  deps.applyGrant = async () => { throw Error('grant failed') }

  const counts = await consumeEntitlementOutbox(deps, { maxBackoffMs: 25, wallTimeBudgetMs: 36 })
  assert.deepEqual(delays, [10, 25])
  assert.equal(counts.failed, 3)
  assert.equal(counts.stuck, 1)
})

test('rejects invalid budget values before reading the outbox', async () => {
  const { deps, calls } = outboxFixture([grant])
  for (const option of ['limit', 'maxPages', 'maxAttemptsPerRun', 'wallTimeBudgetMs', 'maxBackoffMs']) {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
      await assert.rejects(consumeEntitlementOutbox(deps, { [option]: value }), {
        message: 'entitlements_outbox_invalid_config',
      }, `${option} = ${value}`)
    }
  }
  assert.deepEqual(calls, [])
})

for (const [name, page, message] of [
  ['a missing event array', { events: null, nextCursor: null }, 'entitlements_outbox_invalid_page'],
  ['a missing cursor', { events: [grant] }, 'entitlements_outbox_invalid_page'],
  ['an invalid envelope', { events: [{ ...grant, eventId: '' }], nextCursor: null }, 'entitlements_outbox_invalid_event'],
]) {
  test(`fails closed for ${name}`, async () => {
    const { deps, calls, alerts } = outboxFixture([])
    deps.readOutbox = async () => page

    await assert.rejects(consumeEntitlementOutbox(deps), { message })
    assert.deepEqual(calls, [])
    assert.deepEqual(alerts, [])
  })
}

test('replay acknowledges an existing receipt without invoking the callback', async () => {
  const { deps, receipts, acknowledged, effects, calls } = outboxFixture([grant])

  await consumeEntitlementOutbox(deps)
  assert.equal(receipts.has(grant.eventId), true)
  acknowledged.delete(grant.eventId)

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 0, duplicates: 1, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 1,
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
    processed: 0, duplicates: 0, skipped: 1, failed: 0, stuck: 0, deferred: 0, acknowledged: 1,
  })
  assert.deepEqual(receipts, new Set([event.eventId]))
  assert.deepEqual(acknowledged, new Set([event.eventId]))
  assert.deepEqual(effects, [])
})

test('requires an explicit reversal policy before acknowledging a reversal', async () => {
  const { deps, effects, receipts, acknowledged } = outboxFixture([reversal], { config: {} })

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 0, duplicates: 0, skipped: 0, failed: 3, stuck: 1, deferred: 0, acknowledged: 0,
  })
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
