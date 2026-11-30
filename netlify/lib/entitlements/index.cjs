'use strict'

const CONSUMER = 'entitlements'

// The balance port supplies spendable credits. Pro is read independently.
async function getEntitlement(accountId, { readBalance, readPro }) {
  const [{ available }, pro] = await Promise.all([
    readBalance({ accountId }),
    readPro({ accountId }),
  ])
  if (!Number.isSafeInteger(available) || typeof pro !== 'boolean') {
    throw Error('entitlements_invalid_account_state')
  }
  return { accountId, cloudAi: { allowed: available > 0, creditBalance: available }, pro }
}

// transactEvent serializes work for an event ID, commits the receipt and
// entitlement-side changes together, then returns the callback result.
async function processCreditEvent(event, { config, transactEvent }) {
  return transactEvent(event.eventId, async (tx) => {
    if (await tx.hasProcessed()) return false

    if (event.type === 'credits.granted') {
      await tx.applyGrant(event)
    } else {
      const policy = config?.reversalPolicy
      if (policy !== 'debt' && policy !== 'clamp') {
        throw Error('entitlements_reversal_policy_required')
      }
      await tx.applyReversal(event, policy)
    }

    await tx.markProcessed()
    return true
  })
}

// Poll one page. A failure rejects the poll so callers can retry its input cursor.
async function consumeEntitlementOutbox(deps, { cursor = null, limit = 100 } = {}) {
  let page
  try {
    page = await deps.readOutbox({ consumer: CONSUMER, cursor, limit })
  } catch {
    throw Error('entitlements_outbox_read_failed')
  }
  if (!Array.isArray(page?.events)) throw Error('entitlements_outbox_invalid_page')

  const counts = { processed: 0, duplicates: 0, skipped: 0, acknowledged: 0 }
  const acknowledgedIds = new Set()
  for (const event of page.events) {
    const { eventId, type } = event ?? {}
    if (typeof eventId !== 'string' || !eventId || typeof type !== 'string') {
      throw Error('entitlements_outbox_invalid_event')
    }
    if (acknowledgedIds.has(eventId)) {
      counts.duplicates++
      continue
    }

    if (type === 'credits.granted' || type === 'credits.reversed') {
      let applied
      try {
        applied = await processCreditEvent(event, deps)
        if (typeof applied !== 'boolean') throw Error()
      } catch {
        throw Error('entitlements_outbox_processing_failed')
      }
      if (applied) counts.processed++
      else counts.duplicates++
    } else {
      counts.skipped++
    }

    try {
      await deps.ackOutbox({ consumer: CONSUMER, eventId })
    } catch {
      throw Error('entitlements_outbox_ack_failed')
    }
    acknowledgedIds.add(eventId)
    counts.acknowledged++
  }

  return { nextCursor: page.nextCursor, ...counts }
}

module.exports = { getEntitlement, consumeEntitlementOutbox }
