'use strict'

const assert = require('node:assert/strict')
const { existsSync, mkdtempSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const { consumeEntitlementOutbox, getEntitlement } = require('../../netlify/lib/entitlements/index.cjs')
const { grantDevCredits } = require('../../netlify/lib/entitlements/dev-grant.cjs')
const devFixture = require('../../netlify/lib/entitlements/dev-fixture.cjs')

const bin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const suffix = process.platform === 'win32' ? '.exe' : ''
const missingBinary = bin && ['postgres', 'initdb', 'pg_isready', 'pg_ctl']
  .find(name => !existsSync(join(bin, name + suffix)))
const skip = !bin ? 'SLIPUP_CLOUD_TEST_PG_BIN is unset (opt in with local PostgreSQL 17)'
  : missingBinary ? `PostgreSQL binary ${missingBinary}${suffix} is missing from SLIPUP_CLOUD_TEST_PG_BIN` : false

test('dev credit grant reaches entitlements exactly once across outbox and grant replays',
  { skip, timeout: 90_000 }, async t => {
    const { openPostgres, devCreditIntake, devGrantSource } =
      require('../../tools/desktop-cloud-preview/cloud-ai-dev-server/postgres.cjs')
    const { Pool } = require('../cloud-ai/pg-driver.cjs')
    const { loadProductionDatabaseConfig, runtimeConnectionConfig } =
      require('../../netlify/lib/cloud-ai/database-config.cjs')
    const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')

    const root = mkdtempSync(join(__dirname, '.entitlements-outbox-pg-'))
    let pg, pool
    t.after(async () => {
      try {
        await pool?.end()
      } finally {
        try {
          await pg?.close()
        } finally {
          rmSync(root, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    })

    const credits = 10
    pg = await openPostgres({ root, bin, host: '127.0.0.1', credits, signal: t.signal })
    pg.mediaKey.fill(0)
    const config = loadProductionDatabaseConfig('runtime', { env: pg.env })
    pool = new Pool(runtimeConnectionConfig(config))
    const repository = createPostgresRepository({ config, pool, creditIntake: devCreditIntake(),
      additionalGrantSource: devGrantSource })

    const consumer = 'entitlements'
    const accountId = 'entitlements-outbox-test'
    const readEntitlement = () => getEntitlement(accountId, {
      readBalance: ({ accountId }) => repository.balance({ owner: accountId }),
      readPro: async () => false,
    })
    const expectedEntitlement = { accountId, cloudAi: { allowed: true, creditBalance: credits }, pro: false }
    assert.equal((await readEntitlement()).cloudAi.creditBalance, 0)

    let grant
    const { grantId, duplicate } = await grantDevCredits({ accountId, sku: 'dev-seed' }, {
      config: devFixture,
      env: { NODE_ENV: 'test', CONTEXT: 'dev', CLOUD_AI_ENABLED: 'false', DATABASE_URL: pg.env.CLOUD_AI_DATABASE_URL },
      grantCredits: input => {
        grant = input
        return repository.grantCredits(input)
      },
    })
    assert.equal(duplicate, false)
    assert.equal(await pg.readGrantSource(grantId), 'dev')

    const readPending = () => repository.readOutbox({ consumer })
    const emptyPage = { events: [], nextCursor: null }
    const page = await readPending()
    assert.equal(page.events.length, 1)
    const [event] = page.events
    const { eventId } = event
    assert.deepEqual(page, { nextCursor: null, events: [{ eventId, type: 'credits.granted',
      occurredAt: grant.occurredAt, payload: { accountId, purchaseEventId: grant.purchaseEventId, grantId, credits } }] })

    const key = { consumer, eventId }
    const readDelivery = async () => (await pool.query(`
      SELECT s.acknowledged_at, r.recorded_at
      FROM cloud_ai.event_subscriptions s
      LEFT JOIN cloud_ai.outbox_receipts r USING (consumer, event_id)
      WHERE s.consumer=$1 AND s.event_id=$2`, [consumer, eventId])).rows
    assert.deepEqual(await readDelivery(), [{ acknowledged_at: null, recorded_at: null }])

    // 01 already booked the credits. 04 injects the grant handler, so verify the ledger inside the receipt transaction.
    const applyGrant = t.mock.fn(async (tx, delivery) => {
      assert.deepEqual(delivery, event)
      const { rows } = await tx.query(`SELECT credits::int AS credits FROM cloud_ai.ledger_entries
        WHERE kind='purchase' AND account_id=$1 AND purchase_event_id=$2`,
      [delivery.payload.accountId, delivery.payload.grantId])
      assert.deepEqual(rows, [{ credits }])
    })
    const alert = t.mock.fn(async () => {})
    const deps = {
      readOutbox: repository.readOutbox, withOutboxReceipt: repository.withOutboxReceipt, applyGrant, alert,
    }
    assert.deepEqual(await consumeEntitlementOutbox(deps), {
      processed: 1, duplicates: 0, skipped: 0, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 1,
    })
    assert.equal(applyGrant.mock.callCount(), 1)
    const [firstDelivery, ...extraDeliveries] = await readDelivery()
    assert.deepEqual(extraDeliveries, [])
    assert.ok(firstDelivery?.recorded_at instanceof Date)
    assert.ok(firstDelivery.acknowledged_at instanceof Date)
    assert.deepEqual(await readPending(), emptyPage)
    assert.deepEqual(await readEntitlement(), expectedEntitlement)

    // Make the same event pending again while keeping its receipt.
    await pool.query(`UPDATE cloud_ai.event_subscriptions SET acknowledged_at=NULL
      WHERE consumer=$1 AND event_id=$2`, [consumer, eventId])
    assert.deepEqual(await readPending(), page)
    assert.deepEqual(await consumeEntitlementOutbox(deps), {
      processed: 0, duplicates: 1, skipped: 0, failed: 0, failureRecordErrors: 0, stuck: 0, deferred: 0, acknowledged: 1,
    })
    assert.equal(applyGrant.mock.callCount(), 1)
    const [replayedDelivery] = await readDelivery()
    assert.ok(replayedDelivery?.acknowledged_at instanceof Date)
    assert.deepEqual(replayedDelivery.recorded_at, firstDelivery.recorded_at)
    await repository.ackOutbox(key)
    assert.deepEqual(await readDelivery(), [replayedDelivery])
    assert.deepEqual(await readPending(), emptyPage)
    assert.deepEqual(await readEntitlement(), expectedEntitlement)

    // Replay the same purchase. The helper generates a fresh purchase ID on each call.
    assert.deepEqual(await repository.grantCredits(grant), { grantId, duplicate: true })
    assert.deepEqual(await readPending(), emptyPage)
    assert.deepEqual(await readDelivery(), [replayedDelivery])
    assert.deepEqual(await readEntitlement(), expectedEntitlement)
    assert.equal(alert.mock.callCount(), 0)
  })
