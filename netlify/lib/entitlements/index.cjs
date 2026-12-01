'use strict'

const { setTimeout: sleep } = require('node:timers/promises')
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
    await deps.applyReversal(tx, event, policy)
  } else {
    return false
  }
  return true
}

// One poll makes at most maxPages reads, maxPages * limit * maxAttemptsPerRun
// receipt calls, maxPages * limit alerts, and maxPages * limit * (maxAttemptsPerRun - 1)
// waits. Each wait is capped at maxBackoffMs. Wall time can exceed wallTimeBudgetMs
// by the work already started (a read, a wait, or a receipt attempt and its alert)
// plus local processing. A hard time bound requires timeouts on those dependencies.
async function consumeEntitlementOutbox(deps, {
  limit = 100,
  maxPages = 100,
  maxAttemptsPerRun = deps.config?.maxAttemptsPerRun === undefined ? 3 : deps.config.maxAttemptsPerRun,
  wallTimeBudgetMs = 20_000,
  maxBackoffMs = 2_000,
} = {}) {
  const budgets = [limit, maxPages, maxAttemptsPerRun, wallTimeBudgetMs, maxBackoffMs]
  if (typeof deps.alert !== 'function' ||
      budgets.some((value) => !Number.isSafeInteger(value) || value < 1)) {
    throw Error('entitlements_outbox_invalid_config')
  }

  const wait = deps.sleep ?? sleep
  const backoff = deps.backoff ?? ((retry) => 100 * 2 ** retry)
  const now = deps.now ?? (() => performance.now())
  const startedAt = now()
  const exceedsBudget = (delay = 0) => now() - startedAt + delay > wallTimeBudgetMs
  const counts = { processed: 0, duplicates: 0, skipped: 0, failed: 0, stuck: 0, deferred: 0, acknowledged: 0 }
  const stuckPurchases = new Set()
  const stuckEvents = new Set()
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
      if (stuckEvents.has(eventId)) continue
      const purchaseEventId = event.payload?.purchaseEventId
      if (type === 'credits.reversed' && stuckPurchases.has(purchaseEventId)) {
        counts.deferred++
        continue
      }

      for (let attempt = 0; attempt < maxAttemptsPerRun; attempt++) {
        if (exceedsBudget()) return { ...counts, budgetExhausted: true }
        let receipt
        try {
          receipt = await deps.withOutboxReceipt({ consumer: CONSUMER, eventId }, (tx) => (
            applyOutboxEvent(deps, tx, event)
          ))
        } catch {
          // Failed counts all failed attempts. Stuck counts events that exhaust their retries.
          counts.failed++
          if (attempt + 1 < maxAttemptsPerRun) {
            // Node timers turn delays above the signed 32-bit limit into a 1 ms wait.
            const delay = Math.min(backoff(attempt), maxBackoffMs, 2_147_483_647)
            if (exceedsBudget(delay)) return { ...counts, budgetExhausted: true }
            await wait(delay)
            continue
          }
          if (type === 'credits.granted' && typeof purchaseEventId === 'string' && purchaseEventId) {
            stuckPurchases.add(purchaseEventId)
          }
          counts.stuck++
          stuckEvents.add(eventId)
          try {
            await deps.alert({ code: 'entitlements_outbox_stuck', consumer: CONSUMER, eventId })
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
