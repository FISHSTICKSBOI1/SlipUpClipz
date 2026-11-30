'use strict'

const { randomUUID } = require('node:crypto')

async function emitEvent(c, kind, accountId, subjectId, credits = null) {
  const consumer = kind.startsWith('credits.') ? '04' : kind === 'data.deleted' ? '05' : null
  await c.query(`WITH event AS (
    INSERT INTO cloud_ai.account_events(kind,account_id,subject_id,credits) VALUES($1,$2,$3,$4)
    ON CONFLICT(kind,subject_id) DO NOTHING RETURNING event_id
  ) INSERT INTO cloud_ai.event_deliveries(event_id,consumer)
    SELECT event_id,$5 FROM event WHERE $5::text IS NOT NULL`, [kind, accountId, subjectId, credits, consumer])
}

function deliveryOperations(tx, one) {
  return {
    async deliverEvents({ consumer, transport, now = Date.now, signal, limit = 20, leaseMs = 30_000,
      maxAttempts = 5, backoffMs = 1000 } = {}) {
      if (!['04', '05'].includes(consumer) || typeof transport !== 'function' ||
          ![[limit, 100], [leaseMs, 300_000], [maxAttempts, 100], [backoffMs, 300_000]]
            .every(([value, max]) => Number.isInteger(value) && value >= 1 && value <= max))
        throw new Error('invalid_event_delivery_configuration')
      const summary = { delivered: 0, retried: 0, deadLettered: 0 }
      for (let i = 0; i < limit && !signal?.aborted; i++) {
        const leaseId = randomUUID()
        const at = now()
        const event = await tx(c => one(c, `WITH candidate AS (
          SELECT event_id FROM cloud_ai.event_deliveries WHERE consumer=$1
            AND delivered_at IS NULL AND dead_at IS NULL AND available_at<=$2
            AND (lease_until IS NULL OR lease_until<=$2)
          ORDER BY available_at,event_id LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE cloud_ai.event_deliveries d SET
          dead_at=CASE WHEN d.attempts >= $5 THEN $2::timestamptz END,
          lease_id=CASE WHEN d.attempts < $5 THEN $3::uuid END,
          lease_until=CASE WHEN d.attempts < $5 THEN $4::timestamptz END,
          attempts=d.attempts + CASE WHEN d.attempts < $5 THEN 1 ELSE 0 END
        FROM candidate JOIN cloud_ai.account_events e USING(event_id)
        WHERE d.event_id=e.event_id AND d.consumer=$1
        RETURNING e.*,d.attempts,d.dead_at`,
        [consumer, new Date(at), leaseId, new Date(at + leaseMs), maxAttempts]))
        if (!event) break
        if (event.dead_at) {
          summary.deadLettered++
          continue
        }
        const { event_id: eventId, kind, account_id: accountId, subject_id: subjectId, credits } = event
        const payload = kind === 'data.deleted' ? { accountId, requestId: subjectId }
          : { accountId, [kind === 'credits.granted' ? 'grantId' : 'reversalId']: subjectId, credits: Number(credits) }
        const ok = await send(transport, { eventId, kind, payload }, signal, leaseMs)
        const finishedAt = now()
        const dead = !ok && event.attempts >= maxAttempts
        const delay = Math.min(300_000, backoffMs * 2 ** Math.min(event.attempts - 1, 20))
        const acknowledged = await tx(c => one(c, `UPDATE cloud_ai.event_deliveries SET lease_id=NULL,lease_until=NULL,
          delivered_at=CASE WHEN $4 THEN $5::timestamptz END,
          dead_at=CASE WHEN $6 THEN $5::timestamptz END,available_at=$7
          WHERE event_id=$1 AND consumer=$2 AND lease_id=$3 AND lease_until>$5 RETURNING event_id`,
        [eventId, consumer, leaseId, ok, new Date(finishedAt), dead, new Date(finishedAt + delay)]))
        if (acknowledged) summary[ok ? 'delivered' : dead ? 'deadLettered' : 'retried']++
      }
      return summary
    },
  }
}

async function send(transport, event, signal, leaseMs) {
  const deadline = new AbortController()
  const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  if (stop.aborted) return false
  let cancel
  const timer = setTimeout(() => deadline.abort(), leaseMs)
  try {
    return await Promise.race([
      new Promise(resolve => {
        cancel = () => resolve(false)
        stop.addEventListener('abort', cancel, { once: true })
      }),
      Promise.resolve().then(() => transport(event, { signal: stop })).then(() => true, () => false),
    ])
  } finally {
    clearTimeout(timer)
    stop.removeEventListener('abort', cancel)
  }
}

module.exports = { emitEvent, deliveryOperations }
