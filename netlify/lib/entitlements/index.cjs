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

// Poll one page. A failure rejects the poll so callers can retry its input cursor.
// Credit handlers must use the transaction that commits the receipt and acknowledgement.
async function consumeEntitlementOutbox(deps, { cursor = null, limit = 100 } = {}) {
  let page
  try {
    page = await deps.readOutbox({ consumer: CONSUMER, cursor, limit })
  } catch {
    throw Error('entitlements_outbox_read_failed')
  }
  if (!Array.isArray(page?.events)) throw Error('entitlements_outbox_invalid_page')

  const counts = { processed: 0, duplicates: 0, skipped: 0, acknowledged: 0 }
  for (const event of page.events) {
    const { eventId, type } = event ?? {}
    if (typeof eventId !== 'string' || !eventId || typeof type !== 'string') {
      throw Error('entitlements_outbox_invalid_event')
    }
    let receipt
    try {
      receipt = await deps.withOutboxReceipt({ consumer: CONSUMER, eventId }, async (tx) => {
        if (type === 'credits.granted') {
          await deps.applyGrant(tx, event)
        } else if (type === 'credits.reversed') {
          const policy = deps.config?.reversalPolicy
          if (policy !== 'debt' && policy !== 'clamp') {
            throw Error('entitlements_reversal_policy_required')
          }
          await deps.applyReversal(tx, event, policy)
        } else {
          return false
        }
        return true
      })
    } catch {
      throw Error('entitlements_outbox_processing_failed')
    }

    if (receipt?.skipped === true) counts.duplicates++
    else if (receipt?.skipped === false && receipt.result === true) counts.processed++
    else if (receipt?.skipped === false && receipt.result === false) counts.skipped++
    else throw Error('entitlements_outbox_processing_failed')
    counts.acknowledged++
  }

  return { nextCursor: page.nextCursor, ...counts }
}

module.exports = { getEntitlement, consumeEntitlementOutbox }
