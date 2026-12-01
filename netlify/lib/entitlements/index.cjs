'use strict'

const { setTimeout: sleep } = require('node:timers/promises')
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

// Credit handlers must use the transaction that commits the receipt and acknowledgement.
async function applyOutboxEvent(deps, tx, event) {
  if (event.type === 'credits.granted') {
    await deps.applyGrant(tx, event)
  } else if (event.type === 'credits.reversed') {
    const policy = deps.config?.reversalPolicy
    if (policy !== 'debt' && policy !== 'clamp') {
      throw Error('entitlements_reversal_policy_required')
    }
    await deps.applyReversal(tx, event, policy)
  } else {
    return false
  }
  return true
}

// One poll makes at most maxPages readOutbox calls and
// maxPages * limit * maxAttemptsPerRun withOutboxReceipt calls.
async function consumeEntitlementOutbox(deps, { limit = 100, maxPages = 100 } = {}) {
  const maxAttempts = deps.config?.maxAttemptsPerRun ?? 3
  const wait = deps.sleep ?? sleep
  const backoff = deps.backoff ?? ((retry) => 100 * 2 ** retry)
  if (!Number.isSafeInteger(limit) || limit < 1 ||
      !Number.isSafeInteger(maxPages) || maxPages < 1 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw Error('entitlements_outbox_invalid_config')
  }

  const counts = { processed: 0, duplicates: 0, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 0 }
  const stuckPurchases = new Set()
  const stuckEvents = new Set()
  let cursor = null
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    let page
    try {
      page = await deps.readOutbox({ consumer: CONSUMER, cursor, limit })
    } catch {
      throw Error('entitlements_outbox_read_failed')
    }
    if (!Array.isArray(page?.events) || page.events.length > limit ||
        (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
      throw Error('entitlements_outbox_invalid_page')
    }

    for (const event of page.events) {
      const { eventId, type } = event ?? {}
      if (typeof eventId !== 'string' || !eventId || typeof type !== 'string') {
        throw Error('entitlements_outbox_invalid_event')
      }
      if (stuckEvents.has(eventId)) continue
      const purchaseEventId = event.payload?.purchaseEventId
      if (type === 'credits.reversed' && stuckPurchases.has(purchaseEventId)) {
        counts.deferred++
        continue
      }

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let receipt
        try {
          receipt = await deps.withOutboxReceipt({ consumer: CONSUMER, eventId }, (tx) => (
            applyOutboxEvent(deps, tx, event)
          ))
        } catch {
          // Failed counts all failed attempts. Stuck counts events that exhaust their retries.
          counts.failed++
          if (attempt + 1 < maxAttempts) {
            await wait(backoff(attempt))
            continue
          }
          if (type === 'credits.granted' && typeof purchaseEventId === 'string' && purchaseEventId) {
            stuckPurchases.add(purchaseEventId)
          }
          counts.stuck++
          stuckEvents.add(eventId)
          try {
            await deps.alert?.({ code: 'entitlements_outbox_stuck', consumer: CONSUMER, eventId })
          } catch {
            // Alert delivery must not interrupt the scan.
          }
          break
        }

        if (receipt?.skipped === true) counts.duplicates++
        else if (receipt?.skipped === false && receipt.result === true) counts.processed++
        else if (receipt?.skipped === false && receipt.result === false) counts.skipped++
        else throw Error('entitlements_outbox_processing_failed')
        counts.acknowledged++
        break
      }
    }

    cursor = page.nextCursor
    if (cursor === null) break
  }

  return counts
}

module.exports = { getEntitlement, consumeEntitlementOutbox }
