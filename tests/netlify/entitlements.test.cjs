'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { consumeEntitlementOutbox, getEntitlement, getStuckEventState, resetStuckEvent } = require('../../netlify/lib/entitlements/index.cjs')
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
  const failures = []
  const deps = {
    config,
    async alert(alert) {
      alerts.push(alert)
    },
    async recordConsumerFailure(input) {
      failures.push(input)
      return { stuck: false, becameStuck: false }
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
  return { deps, receipts, acknowledged, effects, calls, alerts, failures }
}

test('polls as entitlements, handles both event types and attempts a repeated event once per poll', async () => {
  const { deps, effects, calls } = outboxFixture([grant, grant, reversal])

  assert.deepEqual(await consumeEntitlementOutbox(deps, { cursor: 'start', limit: 12 }), {
    processed: 2, duplicates: 0, skipped: 0, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 2,
  })
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
  assert.deepEqual(calls, [
    ['read', { consumer: 'entitlements', cursor: null, limit: 12 }],
    ['withOutboxReceipt', { consumer: 'entitlements', eventId: grant.eventId }],
    ['callback', grant.eventId],
    ['withOutboxReceipt', { consumer: 'entitlements', eventId: reversal.eventId }],
    ['callback', reversal.eventId],
  ])
})

test('passes the injected debt policy to reversal processing', async () => {
  const { deps, effects } = outboxFixture([reversal], { config: { reversalPolicy: 'debt' } })

  await consumeEntitlementOutbox(deps)

  assert.deepEqual(effects, [['reversal', reversal, 'debt']])
})

test('records a failed grant once per poll and leaves it unacknowledged', async () => {
  const { deps, calls, failures, receipts, acknowledged, effects, alerts } = outboxFixture([grant, grant])
  const applyGrant = deps.applyGrant
  const now = 1_800_000_000_000
  let clockReads = 0
  deps.now = () => { clockReads++; return now }
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    throw Error('grant failed after writing')
  }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.failed, 1)
  assert.equal(counts.stuck, 0)
  assert.equal(clockReads, 1)
  assert.deepEqual(failures, [{
    consumer: 'entitlements', eventId: grant.eventId, errorCode: 'outbox_processing_failed', now,
  }])
  assert.equal(calls.filter(([operation]) => operation === 'withOutboxReceipt').length, 1)
  assert.equal(receipts.size, 0)
  assert.equal(acknowledged.size, 0)
  assert.deepEqual(effects, [])
  assert.deepEqual(alerts, [])
})

test('counts an already-stuck failure without alerting', async () => {
  const { deps, alerts } = outboxFixture([grant])
  deps.applyGrant = async () => { throw Error('grant failed') }
  deps.recordConsumerFailure = async () => ({ stuck: true, becameStuck: false })

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.failed, 1)
  assert.equal(counts.stuck, 1)
  assert.deepEqual(alerts, [])
})

test('alerts once with IDs on the stuck transition and continues after alert failure', async () => {
  const unrelated = { ...grant, eventId: 'event-unrelated' }
  const { deps, alerts, acknowledged } = outboxFixture([grant, unrelated])
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    if (event === grant) throw Error('grant failed')
    await applyGrant(tx, event)
  }
  let stuck = false
  deps.recordConsumerFailure = async () => {
    assert.equal(stuck, false)
    stuck = true
    return { stuck, becameStuck: true }
  }
  const readOutbox = deps.readOutbox
  deps.readOutbox = async (query) => {
    const page = await readOutbox(query)
    return { ...page, events: page.events.filter(event => !stuck || event !== grant) }
  }
  const alert = deps.alert
  deps.alert = async (payload) => {
    await alert(payload)
    throw Error('alert transport failed')
  }

  assert.equal((await consumeEntitlementOutbox(deps)).stuck, 1)
  assert.equal((await consumeEntitlementOutbox(deps)).stuck, 0)
  assert.deepEqual(acknowledged, new Set([unrelated.eventId]))
  assert.deepEqual(alerts, [
    { code: 'entitlements_outbox_stuck', consumer: 'entitlements', eventId: grant.eventId },
  ])
})

test('alerts once across two overlapping failure reports for the same event', { timeout: 5000 }, async () => {
  const { deps, alerts } = outboxFixture([grant])
  deps.applyGrant = async () => { throw Error('grant failed') }
  const bothReporting = Promise.withResolvers()
  let reports = 0
  deps.recordConsumerFailure = async () => {
    const report = ++reports
    if (report === 2) bothReporting.resolve()
    await bothReporting.promise
    return { stuck: true, becameStuck: report === 1 }
  }

  const results = await Promise.all([
    consumeEntitlementOutbox(deps),
    consumeEntitlementOutbox(deps),
  ])
  assert.equal(reports, 2)
  assert.deepEqual(results.map(({ failed, stuck }) => ({ failed, stuck })), [
    { failed: 1, stuck: 1 },
    { failed: 1, stuck: 1 },
  ])
  assert.deepEqual(alerts, [
    { code: 'entitlements_outbox_stuck', consumer: 'entitlements', eventId: grant.eventId },
  ])
})

test('defers a dispute-win re-grant held behind an earlier event without recording a failure', async () => {
  const regrant = { ...grant, eventId: 'event-dispute-win', payload: { ...grant.payload, grantId: 'dispute-win-grant' } }
  const { deps, failures, alerts, acknowledged, effects } = outboxFixture([regrant])
  deps.withOutboxReceipt = async ({ eventId }) => {
    assert.equal(eventId, regrant.eventId)
    throw Object.assign(Error('earlier event for the same purchase is pending'), { code: 'outbox_retry_deferred' })
  }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.deferred, 1)
  assert.equal(counts.failed, 0)
  assert.equal(acknowledged.size, 0)
  assert.deepEqual(effects, [])
  assert.deepEqual(failures, [])
  assert.deepEqual(alerts, [])
})

test('records an unavailable dependency without alerting before the stuck transition', async () => {
  const { deps, failures, alerts } = outboxFixture([grant])
  deps.applyGrant = async () => { throw Error('dependency_unavailable') }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.failed, 1)
  assert.equal(counts.stuck, 0)
  assert.deepEqual(failures.map(({ errorCode }) => errorCode), ['dependency_unavailable'])
  assert.deepEqual(alerts, [])
})

test('counts a failure recording error and continues the poll', async () => {
  const unrelated = { ...grant, eventId: 'event-unrelated' }
  const { deps, acknowledged, receipts } = outboxFixture([grant, unrelated])
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    if (event === grant) throw Error('grant failed')
    await applyGrant(tx, event)
  }
  deps.recordConsumerFailure = async () => { throw Error('failure store unavailable') }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.failed, 1)
  assert.equal(counts.failureRecordErrors, 1)
  assert.equal(counts.processed, 1)
  assert.deepEqual(acknowledged, new Set([unrelated.eventId]))
  assert.deepEqual(receipts, acknowledged)
})

test('records a reversal before its grant and applies it in a later poll', async () => {
  const { deps, effects, acknowledged, failures } = outboxFixture([reversal, grant])
  const applyReversal = deps.applyReversal
  const rejected = []
  deps.applyReversal = async (tx, event, policy) => {
    if (!effects.some(([operation]) => operation === 'grant')) {
      rejected.push('entitlements_grant_not_applied')
      throw Error('entitlements_grant_not_applied')
    }
    await applyReversal(tx, event, policy)
  }

  const first = await consumeEntitlementOutbox(deps)
  assert.equal(first.failed, 1)
  assert.equal(first.processed, 1)
  assert.deepEqual(rejected, ['entitlements_grant_not_applied'])
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.equal(failures.length, 1)
  assert.equal(failures[0].eventId, reversal.eventId)
  assert.equal(failures[0].errorCode, 'outbox_processing_failed')

  assert.equal((await consumeEntitlementOutbox(deps)).processed, 1)
  assert.deepEqual(effects, [['grant', grant], ['reversal', reversal, 'clamp']])
  assert.deepEqual(acknowledged, new Set([grant.eventId, reversal.eventId]))
})

test('processes unrelated events on the next page after a failed grant', async () => {
  const unrelated = {
    ...grant, eventId: 'event-unrelated',
    payload: { ...grant.payload, purchaseEventId: 'stripe:unrelated' },
  }
  const { deps, acknowledged, failures } = outboxFixture([], {
    pages: new Map([
      [null, { events: [grant], nextCursor: 'next-page' }],
      ['next-page', { events: [unrelated], nextCursor: null }],
    ]),
  })
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    if (event === grant) throw Error('database_unavailable')
    await applyGrant(tx, event)
  }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.processed, 1)
  assert.deepEqual(acknowledged, new Set([unrelated.eventId]))
  assert.deepEqual(failures.map(({ eventId, errorCode }) => [eventId, errorCode]),
    [[grant.eventId, 'database_unavailable']])
})

test('defers a reversal after its grant fails in the same poll', async () => {
  const { deps, calls, acknowledged, failures } = outboxFixture([grant, reversal])
  deps.applyGrant = async () => { throw Error('grant failed') }

  const counts = await consumeEntitlementOutbox(deps)
  assert.equal(counts.deferred, 1)
  assert.equal(acknowledged.size, 0)
  assert.deepEqual(failures.map(({ eventId }) => eventId), [grant.eventId])
  assert.equal(calls.some(([operation, query]) =>
    operation === 'withOutboxReceipt' && query.eventId === reversal.eventId), false)
})

test('passes operator state and reset requests to the entitlements retry ports', async (t) => {
  const eventId = grant.eventId
  const key = { consumer: 'entitlements', eventId }
  const state = { stuck: true, attempts: 10 }
  const deps = {
    consumerEventState: t.mock.fn(async () => state),
    resetStuckEvent: t.mock.fn(async () => ({ reset: true })),
  }

  assert.equal(await getStuckEventState({ eventId }, deps), state)
  assert.deepEqual(deps.consumerEventState.mock.calls[0].arguments, [key])
  for (const operator of ['', '_leading', 'two words', 'a'.repeat(65), null]) {
    await assert.rejects(resetStuckEvent({ eventId, operator }, deps), { message: 'invalid_outbox_operator' })
  }
  const operator = 'Ops:person-1.prod_2'
  assert.deepEqual(await resetStuckEvent({ eventId, operator }, deps), { reset: true })
  assert.equal(deps.resetStuckEvent.mock.callCount(), 1)
  assert.deepEqual(deps.resetStuckEvent.mock.calls[0].arguments, [{ ...key, operator }])
})

test('bounds reads and receipt attempts when pending events span more than maxPages', async () => {
  const maxPages = 3
  const limit = 5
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

  await consumeEntitlementOutbox(deps, { maxPages, limit })
  assert.equal(calls.filter(([operation]) => operation === 'read').length, maxPages)
  assert.equal(calls.filter(([operation]) => operation === 'withOutboxReceipt').length,
    maxPages * limit)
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
  deps.monotonicNow = () => time
  const applyGrant = deps.applyGrant
  deps.applyGrant = async (tx, event) => {
    await applyGrant(tx, event)
    time += 11
  }

  assert.deepEqual(await consumeEntitlementOutbox(deps, { wallTimeBudgetMs: 10 }), {
    processed: 1, duplicates: 0, skipped: 0, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 1,
    budgetExhausted: true,
  })
  assert.deepEqual(acknowledged, new Set([grant.eventId]))
  assert.deepEqual(receipts, new Set([grant.eventId]))
  assert.deepEqual(effects, [['grant', grant]])
  assert.equal((await consumeEntitlementOutbox(deps)).processed, 1)
  assert.equal(acknowledged.has(reversal.eventId), true)
})

test('wall-time budget stops before the next page read', async () => {
  const { deps, calls } = outboxFixture([], {
    pages: new Map([[null, { events: [], nextCursor: 'next-page' }]]),
  })
  let time = 0
  deps.monotonicNow = () => time
  const readOutbox = deps.readOutbox
  deps.readOutbox = async (query) => {
    time += 20_001
    return readOutbox(query)
  }

  assert.equal((await consumeEntitlementOutbox(deps)).budgetExhausted, true)
  assert.deepEqual(calls, [['read', { consumer: 'entitlements', cursor: null, limit: 100 }]])
})

test('rejects invalid budget values before reading the outbox', async () => {
  const { deps, calls } = outboxFixture([grant])
  for (const option of ['limit', 'maxPages', 'wallTimeBudgetMs']) {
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
    processed: 0, duplicates: 1, skipped: 0, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 1,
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
    processed: 0, duplicates: 0, skipped: 1, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 1,
  })
  assert.deepEqual(receipts, new Set([event.eventId]))
  assert.deepEqual(acknowledged, new Set([event.eventId]))
  assert.deepEqual(effects, [])
})

test('requires an explicit reversal policy before acknowledging a reversal', async () => {
  const { deps, effects, receipts, acknowledged } = outboxFixture([reversal], { config: {} })

  assert.deepEqual(await consumeEntitlementOutbox(deps), {
    processed: 0, duplicates: 0, skipped: 0, failed: 1, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 0,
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
