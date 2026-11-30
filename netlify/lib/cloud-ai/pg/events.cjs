'use strict'

const { fail } = require('../domain.cjs')

const consumerName = 'entitlements'
const creditKinds = "e.kind IN ('credits.granted','credits.reversed')"
const belongs = `e.event_id=s.event_id AND s.consumer=$1 AND s.event_id=$2 AND ${creditKinds}`
const isEventId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)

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

function deliveryOperations(tx, one, receiptTx) {
  const acknowledge = (c, args) => one(c, `UPDATE cloud_ai.event_subscriptions s SET acknowledged_at=clock_timestamp()
    FROM cloud_ai.account_events e WHERE ${belongs} AND s.acknowledged_at IS NULL RETURNING s.event_id`, args)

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
        const { rows } = await c.query(`SELECT e.event_id,e.kind,e.occurred_at,e.account_id,e.subject_id,e.credits,
            COALESCE(p.intake_key,p.purchase_event_id::text) AS purchase_key,r.intake_reason AS reason
          FROM cloud_ai.event_subscriptions s JOIN cloud_ai.account_events e USING(event_id)
          LEFT JOIN cloud_ai.purchase_reversals r ON e.kind='credits.reversed' AND r.reversal_id=e.subject_id
          LEFT JOIN cloud_ai.reversal_applications a ON a.reversal_id=r.reversal_id
          JOIN cloud_ai.purchase_events p ON p.purchase_event_id=CASE WHEN e.kind='credits.granted'
            THEN e.subject_id ELSE a.purchase_event_id END
          WHERE s.consumer=$1 AND s.stream_position>$2 AND s.acknowledged_at IS NULL AND ${creditKinds}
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
    async withOutboxReceipt({ consumer, eventId } = {}, processEvent) {
      const args = eventArgs(consumer, eventId)
      if (typeof processEvent !== 'function') fail('invalid_outbox_callback')
      return receiptTx(async c => {
        const subscription = await one(c, `SELECT s.event_id FROM cloud_ai.event_subscriptions s
          JOIN cloud_ai.account_events e ON ${belongs} FOR UPDATE OF s`, args)
        if (!subscription) fail('outbox_event_not_found', 404)
        // Read after acquiring the subscription lock so a concurrent receipt is visible.
        const receipt = await one(c, `SELECT 1 FROM cloud_ai.outbox_receipts WHERE consumer=$1 AND event_id=$2`, args)
        if (receipt) {
          await acknowledge(c, args)
          return { skipped: true }
        }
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

module.exports = { emitEvent, deliveryOperations }
