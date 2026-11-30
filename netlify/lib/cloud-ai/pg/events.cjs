'use strict'

const { fail } = require('../domain.cjs')

const consumerName = 'entitlements'
const creditKinds = "e.kind IN ('credits.granted','credits.reversed')"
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

function envelope(row) {
  const { event_id: eventId, kind: type, occurred_at, account_id: accountId, subject_id: id,
    purchase_key: purchaseEventId, reason, credits } = row
  const details = type === 'credits.granted' ? { grantId: id } : { reversalId: id, reason }
  return { eventId, type, occurredAt: occurred_at.getTime(),
    payload: { accountId, purchaseEventId, ...details, credits: Number(credits) } }
}

function deliveryOperations(tx, one) {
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
      requireConsumer(consumer)
      if (!isEventId(eventId)) fail('outbox_event_not_found', 404)
      await tx(async c => {
        const args = [consumer, eventId]
        const belongs = `e.event_id=s.event_id AND s.consumer=$1 AND s.event_id=$2 AND ${creditKinds}`
        const changed = await one(c, `UPDATE cloud_ai.event_subscriptions s SET acknowledged_at=clock_timestamp()
          FROM cloud_ai.account_events e WHERE ${belongs} AND s.acknowledged_at IS NULL RETURNING s.event_id`, args)
        if (!changed && !await one(c, `SELECT s.event_id FROM cloud_ai.event_subscriptions s
          JOIN cloud_ai.account_events e ON ${belongs}`, args)) fail('outbox_event_not_found', 404)
      })
    },
  }
}

module.exports = { emitEvent, deliveryOperations }
