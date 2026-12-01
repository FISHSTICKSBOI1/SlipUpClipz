'use strict'

const { performance } = require('node:perf_hooks')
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
    // The handler must throw entitlements_grant_not_applied if the purchase's grant
    // has not been applied in order to roll back the receipt and retry the reversal.
    await deps.applyReversal(tx, event, policy)
  } else {
    return false
  }
  return true
}

function getStuckEventState({ eventId }, { consumerEventState }) {
  return consumerEventState({ consumer: CONSUMER, eventId })
}

async function resetStuckEvent({ eventId, operator }, deps) {
  if (typeof operator !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(operator)) {
    throw Error('invalid_outbox_operator')
  }
  return deps.resetStuckEvent({ consumer: CONSUMER, eventId, operator })
}

// Each poll makes at most maxPages reads and maxPages * limit receipt attempts.
// Work already started may exceed the wall-time budget.
async function consumeEntitlementOutbox(deps, {
  limit = 100,
  maxPages = 100,
  wallTimeBudgetMs = 20_000,
} = {}) {
  const budgets = [limit, maxPages, wallTimeBudgetMs]
  if (typeof deps.alert !== 'function' ||
      budgets.some((value) => !Number.isSafeInteger(value) || value < 1)) {
    throw Error('entitlements_outbox_invalid_config')
  }

  const monotonicNow = deps.monotonicNow ?? (() => performance.now())
  const now = deps.now ?? Date.now
  const startedAt = monotonicNow()
  const exceedsBudget = () => monotonicNow() - startedAt > wallTimeBudgetMs
  const counts = {
    processed: 0, duplicates: 0, skipped: 0, failed: 0, failureRecordErrors: 0,
    stuck: 0, deferred: 0, acknowledged: 0,
  }
  const failedPurchases = new Set()
  const attemptedEvents = new Set()
  let cursor = null
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    if (exceedsBudget()) return { ...counts, budgetExhausted: true }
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
      if (attemptedEvents.has(eventId)) continue
      if (exceedsBudget()) return { ...counts, budgetExhausted: true }
      attemptedEvents.add(eventId)
      const purchaseEventId = event.payload?.purchaseEventId
      if (type === 'credits.reversed' && failedPurchases.has(purchaseEventId)) {
        counts.deferred++
        continue
      }

      let receipt
      const key = { consumer: CONSUMER, eventId }
      try {
        receipt = await deps.withOutboxReceipt(key, (tx) => applyOutboxEvent(deps, tx, event))
      } catch (error) {
        const code = error?.code ?? error?.message
        if (code === 'outbox_retry_deferred') {
          counts.deferred++
          continue
        }

        counts.failed++
        if (type === 'credits.granted' && typeof purchaseEventId === 'string' && purchaseEventId) {
          failedPurchases.add(purchaseEventId)
        }
        const failedAt = now()
        const errorCode = code === 'database_unavailable' || code === 'dependency_unavailable'
          ? code : 'outbox_processing_failed'
        let failure
        try {
          failure = await deps.recordConsumerFailure({ ...key, errorCode, now: failedAt })
        } catch {
          counts.failureRecordErrors++
          continue
        }
        if (failure?.stuck === true) counts.stuck++
        if (failure?.becameStuck === true) {
          try {
            await deps.alert({ code: 'entitlements_outbox_stuck', ...key })
          } catch {
            // Alert delivery must not interrupt the scan.
          }
        }
        continue
      }

      if (receipt?.skipped === true) counts.duplicates++
      else if (receipt?.skipped === false && receipt.result === true) counts.processed++
      else if (receipt?.skipped === false && receipt.result === false) counts.skipped++
      else throw Error('entitlements_outbox_processing_failed')
      counts.acknowledged++
    }

    cursor = page.nextCursor
    if (cursor === null) break
  }

  return counts
}

module.exports = { getEntitlement, consumeEntitlementOutbox, getStuckEventState, resetStuckEvent }
