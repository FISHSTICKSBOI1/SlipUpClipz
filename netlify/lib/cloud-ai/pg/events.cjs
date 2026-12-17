'use strict'

const { fail } = require('../domain.cjs')

const consumerName = 'entitlements'
const creditKinds = "e.kind IN ('credits.granted','credits.reversed')"
const belongs = `e.event_id=s.event_id AND s.consumer=$1 AND s.event_id=$2 AND ${creditKinds}`
const isEventId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
const DEFAULT_RETRY = Object.freeze({ base: 1_000, max: 300_000, stuckAfterAttempts: 10 })
const failureCodes = new Set(['outbox_processing_failed', 'database_unavailable', 'dependency_unavailable'])
const failureTable = 'cloud_ai.outbox_consumer_failures'
const purchaseKey = 'COALESCE(p.intake_key,p.purchase_event_id::text)'
const orderingKey = `COALESCE(p.reinstates_line,${purchaseKey})`
const purchaseJoins = `LEFT JOIN cloud_ai.purchase_reversals r ON e.kind='credits.reversed' AND r.reversal_id=e.subject_id
  LEFT JOIN cloud_ai.reversal_applications a ON a.reversal_id=r.reversal_id
  LEFT JOIN cloud_ai.purchase_events p ON p.purchase_event_id=CASE WHEN e.kind='credits.granted'
    THEN e.subject_id ELSE a.purchase_event_id END`
const retryExcluded = '(f.stuck_at IS NOT NULL OR f.next_attempt_at>statement_timestamp())'
// Once a retry is due, the failed event can run again, but its successors still wait.
const orderingBlockers = `WITH ordering_blockers AS (
  SELECT ${orderingKey} AS ordering_key,min(s.stream_position) AS first_position
  FROM ${failureTable} f JOIN cloud_ai.event_subscriptions s USING(consumer,event_id)
  JOIN cloud_ai.account_events e USING(event_id)
  ${purchaseJoins}
  WHERE f.consumer=$1 AND f.attempts>0 AND s.acknowledged_at IS NULL AND ${creditKinds}
    AND NOT EXISTS (SELECT 1 FROM cloud_ai.outbox_receipts receipt
      WHERE receipt.consumer=f.consumer AND receipt.event_id=f.event_id)
  GROUP BY ${orderingKey}
)`
const earlierBlocker = `LEFT JOIN ordering_blockers b ON b.ordering_key=${orderingKey}
  AND b.first_position<s.stream_position`
const retryState = row => ({
  attempts: row?.attempts ?? 0,
  nextAttemptAt: row?.next_attempt_at?.getTime() ?? null,
  stuck: row?.stuck_at != null,
})

async function emitEvent(c, kind, accountId, subjectId, occurredAt, credits = null) {
  await c.query(`WITH event AS (
    INSERT INTO cloud_ai.account_events(kind,account_id,subject_id,occurred_at,credits) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(kind,subject_id) DO NOTHING RETURNING event_id,kind
  ) INSERT INTO cloud_ai.event_subscriptions(consumer,event_id)
    SELECT $6,event_id FROM event e WHERE ${creditKinds}`, [kind, accountId, subjectId, new Date(occurredAt), credits, consumerName])
}

function requireConsumer(consumer) {
  if (consumer !== consumerName) fail('unregistered_outbox_consumer', 403)
}

function eventArgs(consumer, eventId) {
  requireConsumer(consumer)
  if (!isEventId(eventId)) fail('outbox_event_not_found', 404)
  return [consumer, eventId]
}

function envelope(row) {
  const { event_id: eventId, kind: type, occurred_at, account_id: accountId, subject_id: id,
    purchase_key: purchaseEventId, reason, credits } = row
  const details = type === 'credits.granted' ? { grantId: id } : { reversalId: id, reason }
  return { eventId, type, occurredAt: occurred_at.getTime(),
    payload: { accountId, purchaseEventId, ...details, credits: Number(credits) } }
}

function deliveryOperations(tx, one, receiptTx, overrides) {
  const { base, max, stuckAfterAttempts } = { ...DEFAULT_RETRY, ...overrides }
  if (![base, max, stuckAfterAttempts].every(n => Number.isInteger(n) && n > 0 && n <= 2147483647) || base > max)
    fail('invalid_outbox_retry_config')
  const acknowledge = (c, args) => one(c, `UPDATE cloud_ai.event_subscriptions s SET acknowledged_at=clock_timestamp()
    FROM cloud_ai.account_events e WHERE ${belongs} AND s.acknowledged_at IS NULL RETURNING s.event_id`, args)
  const lockSubscription = async (c, args) => {
    const subscription = await one(c, `SELECT s.acknowledged_at FROM cloud_ai.event_subscriptions s
      JOIN cloud_ai.account_events e ON ${belongs} FOR UPDATE OF s`, args)
    if (!subscription) fail('outbox_event_not_found', 404)
    return subscription
  }
  const findReceipt = (c, args) => one(c,
    'SELECT 1 FROM cloud_ai.outbox_receipts WHERE consumer=$1 AND event_id=$2', args)
  const findFailure = (c, args) => one(c, `SELECT attempts,last_error_code,first_failed_at,last_failed_at,
    next_attempt_at,stuck_at,alerted_at,reset_by,reset_at FROM ${failureTable}
    WHERE consumer=$1 AND event_id=$2`, args)

  return {
    async readOutbox({ consumer, cursor = null, limit = 20 } = {}) {
      requireConsumer(consumer)
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail('invalid_outbox_limit')
      if (cursor !== null && !isEventId(cursor)) fail('invalid_outbox_cursor')
      return tx(async c => {
        let position = '0'
        if (cursor !== null) {
          const anchor = await one(c, `SELECT s.stream_position FROM cloud_ai.event_subscriptions s
            JOIN cloud_ai.account_events e USING(event_id)
            WHERE s.consumer=$1 AND s.event_id=$2 AND ${creditKinds}`, [consumer, cursor])
          if (!anchor) fail('invalid_outbox_cursor')
          position = anchor.stream_position
        }
        const { rows } = await c.query(`${orderingBlockers}
          SELECT e.event_id,e.kind,e.occurred_at,e.account_id,e.subject_id,e.credits,
            ${purchaseKey} AS purchase_key,
            COALESCE(r.intake_reason,CASE WHEN r.refund_cumulative_credits IS NOT NULL THEN 'refund' END) AS reason
          FROM cloud_ai.event_subscriptions s JOIN cloud_ai.account_events e USING(event_id)
          LEFT JOIN ${failureTable} f USING(consumer,event_id)
          ${purchaseJoins}
          ${earlierBlocker}
          WHERE s.consumer=$1 AND s.stream_position>$2 AND s.acknowledged_at IS NULL AND ${creditKinds}
            AND p.purchase_event_id IS NOT NULL
            AND ${retryExcluded} IS NOT TRUE AND b.first_position IS NULL
          ORDER BY s.stream_position LIMIT $3`, [consumer, position, limit + 1])
        const page = rows.slice(0, limit)
        // An exhausted scan restarts at the oldest pending event on the next poll.
        return { events: page.map(envelope), nextCursor: rows.length > limit ? page.at(-1).event_id : null }
      })
    },
    async ackOutbox({ consumer, eventId } = {}) {
      const args = eventArgs(consumer, eventId)
      await tx(async c => {
        const changed = await acknowledge(c, args)
        if (!changed && !await one(c, `SELECT s.event_id FROM cloud_ai.event_subscriptions s
          JOIN cloud_ai.account_events e ON ${belongs}`, args)) fail('outbox_event_not_found', 404)
      })
    },
    async recordConsumerFailure({ consumer, eventId, errorCode, now = Date.now() } = {}) {
      const args = eventArgs(consumer, eventId)
      if (!failureCodes.has(errorCode)) fail('invalid_outbox_error_code')
      if (!Number.isSafeInteger(now) || !Number.isFinite(+new Date(now)) ||
          !Number.isFinite(+new Date(now + max))) fail('invalid_request')
      const at = new Date(now)
      return tx(async c => {
        const subscription = await lockSubscription(c, args)
        if (subscription.acknowledged_at || await findReceipt(c, args))
          return { ...retryState(), becameStuck: false }
        const previous = await findFailure(c, args)
        if (previous?.stuck_at || (previous?.next_attempt_at && +previous.next_attempt_at > now))
          return { ...retryState(previous), becameStuck: false }
        const attempts = (previous?.attempts ?? 0) + 1
        const stuck = attempts >= stuckAfterAttempts
        const next = stuck ? null : new Date(now + Math.min(max, base * 2 ** Math.min(attempts - 1, 31)))
        const row = await one(c, `INSERT INTO ${failureTable}
          (consumer,event_id,attempts,last_error_code,first_failed_at,last_failed_at,next_attempt_at,stuck_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT(consumer,event_id) DO UPDATE SET attempts=EXCLUDED.attempts,
            last_error_code=EXCLUDED.last_error_code,first_failed_at=EXCLUDED.first_failed_at,
            last_failed_at=EXCLUDED.last_failed_at,next_attempt_at=EXCLUDED.next_attempt_at,stuck_at=EXCLUDED.stuck_at
          RETURNING attempts,next_attempt_at,stuck_at`,
        [...args, attempts, errorCode, previous?.first_failed_at ?? at, at, next, stuck ? at : null])
        return { ...retryState(row), becameStuck: stuck }
      })
    },
    async consumerEventState({ consumer, eventId } = {}) {
      const args = eventArgs(consumer, eventId)
      return tx(async c => {
        const row = await findFailure(c, args)
        return row ? { ...retryState(row), lastErrorCode: row.last_error_code,
          firstFailedAt: row.first_failed_at?.getTime() ?? null, lastFailedAt: row.last_failed_at?.getTime() ?? null,
          stuckAt: row.stuck_at?.getTime() ?? null, alertedAt: row.alerted_at?.getTime() ?? null,
          resetBy: row.reset_by, resetAt: row.reset_at?.getTime() ?? null } : null
      })
    },
    async resetStuckEvent({ consumer, eventId, operator } = {}) {
      const args = eventArgs(consumer, eventId)
      if (typeof operator !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(operator))
        fail('invalid_outbox_operator')
      return tx(async c => {
        const subscription = await lockSubscription(c, args)
        if (subscription.acknowledged_at || await findReceipt(c, args)) return { reset: false }
        const row = await one(c, `UPDATE ${failureTable} SET attempts=0,last_error_code=NULL,first_failed_at=NULL,
          last_failed_at=NULL,next_attempt_at=NULL,stuck_at=NULL,reset_by=$3,reset_at=clock_timestamp()
          WHERE consumer=$1 AND event_id=$2 AND stuck_at IS NOT NULL RETURNING event_id`, [...args, operator])
        return { reset: Boolean(row) }
      })
    },
    async withOutboxReceipt({ consumer, eventId } = {}, processEvent) {
      const args = eventArgs(consumer, eventId)
      if (typeof processEvent !== 'function') fail('invalid_outbox_callback')
      return receiptTx(async c => {
        await lockSubscription(c, args)
        // Read after acquiring the subscription lock so a concurrent receipt is visible.
        const receipt = await findReceipt(c, args)
        if (receipt) {
          await acknowledge(c, args)
          return { skipped: true }
        }
        if (await one(c, `${orderingBlockers}
          SELECT 1 FROM cloud_ai.event_subscriptions s JOIN cloud_ai.account_events e USING(event_id)
          LEFT JOIN ${failureTable} f USING(consumer,event_id)
          ${purchaseJoins}
          ${earlierBlocker}
          WHERE s.consumer=$1 AND s.event_id=$2 AND (${retryExcluded} OR b.first_position IS NOT NULL)`, args))
          fail('outbox_retry_deferred', 409)
        let active = true, result
        try {
          result = await processEvent(Object.freeze({ async query(sql, values) {
            if (!active) fail('outbox_transaction_closed')
            if (typeof sql !== 'string' || !/^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b/i.test(sql))
              fail('invalid_outbox_statement')
            return c.query({ text: sql, values, queryMode: 'extended' })
          } }))
        } catch {
          fail('outbox_processing_failed', 503)
        } finally { active = false }
        await c.query('INSERT INTO cloud_ai.outbox_receipts(consumer,event_id) VALUES($1,$2)', args)
        await acknowledge(c, args)
        return { skipped: false, result }
      })
    },
  }
}

async function maintainOutbox(c, now, limit) {
  const { rows: alerts } = await c.query(`WITH due AS (
    SELECT s.consumer,s.event_id FROM cloud_ai.event_subscriptions s
    JOIN ${failureTable} f USING(consumer,event_id)
    WHERE s.acknowledged_at IS NULL AND f.stuck_at IS NOT NULL AND f.alerted_at IS NULL
    ORDER BY f.stuck_at,s.consumer,s.event_id LIMIT $2 FOR UPDATE OF s SKIP LOCKED
  ) UPDATE ${failureTable} f SET alerted_at=$1 FROM due
    WHERE f.consumer=due.consumer AND f.event_id=due.event_id
      AND f.stuck_at IS NOT NULL AND f.alerted_at IS NULL
    RETURNING f.consumer,f.event_id AS "eventId"`, [now, limit])
  const { rows } = await c.query(`SELECT f.consumer,count(*) AS count FROM ${failureTable} f
    JOIN cloud_ai.event_subscriptions s USING(consumer,event_id)
    WHERE s.acknowledged_at IS NULL AND f.stuck_at IS NOT NULL GROUP BY f.consumer`)
  return { outboxStuckByConsumer: { [consumerName]: 0, ...Object.fromEntries(rows.map(
    ({ consumer, count }) => [consumer, Number(count)])) }, outboxAlerts: alerts }
}

module.exports = { emitEvent, deliveryOperations, maintainOutbox, DEFAULT_RETRY }
