'use strict'

const CREDIT_KIND = 'cloud_credits'
const ACCOUNT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

class CreditError extends Error {
  constructor(code, statusCode = 503) {
    super(code)
    this.statusCode = statusCode
  }
}

function validAccountId(accountId) {
  return typeof accountId === 'string' && ACCOUNT_ID.test(accountId)
}

function assertTestPayments({ stripeKey, config }) {
  if (config?.allowProductionPayments === true) {
    throw new CreditError('entitlements_live_payments_not_authorized')
  }
  if (typeof stripeKey !== 'string' || !/^(sk|rk)_test_.+/.test(stripeKey)) {
    throw new CreditError('entitlements_test_key_required')
  }
}

async function getVerifiedAccount(event, deps) {
  if (typeof deps.verifySession !== 'function') throw new CreditError('entitlements_session_unavailable')
  const session = await deps.verifySession(event)
  if (!validAccountId(session?.accountId)) throw new CreditError('entitlements_unauthenticated', 401)
  return session.accountId
}

async function getCreditBalance(accountId, { readBalance }) {
  const { available } = await readBalance({ accountId })
  if (!Number.isSafeInteger(available)) throw new CreditError('entitlements_invalid_account_state')
  return available
}

async function checkCredits(accountId, needed, deps) {
  if (!Number.isSafeInteger(needed) || needed < 1) throw new CreditError('entitlements_invalid_credit_amount', 400)
  const available = await getCreditBalance(accountId, deps)
  return available < needed ? { ok: false, reason: 'insufficient_credits' } : { ok: true }
}

function configuredValue(mapping, sku) {
  return typeof sku === 'string' && mapping && Object.hasOwn(mapping, sku) ? mapping[sku] : undefined
}

function getSkuCredits(config, sku) {
  const credits = configuredValue(config?.skuCredits, sku)
  if (!Number.isSafeInteger(credits) || credits < 1) throw new CreditError('entitlements_unknown_sku', 400)
  return credits
}

async function createCreditCheckout({ accountId, sku }, deps) {
  assertTestPayments(deps)
  if (!validAccountId(accountId)) throw new CreditError('entitlements_invalid_account', 400)
  getSkuCredits(deps.config, sku)
  const price = configuredValue(deps.config.skuStripeTestPriceIds, sku)
  if (typeof price !== 'string' || !/^price_[A-Za-z0-9_]+$/.test(price)) {
    throw new CreditError('entitlements_test_price_required')
  }
  const metadata = { kind: CREDIT_KIND, sku }
  return (deps.stripe ?? deps.getStripe()).checkout.sessions.create({
    mode: 'payment',
    line_items: [{ price, quantity: 1 }],
    client_reference_id: accountId,
    metadata,
    payment_intent_data: { metadata },
    success_url: new URL('/', deps.siteUrl).href,
    cancel_url: new URL('/', deps.siteUrl).href,
  })
}

function isCreditObject(object) {
  return object?.metadata?.kind === CREDIT_KIND
}

function stripeId(value) {
  return typeof value === 'string' ? value : value?.id
}

function assertTestEvent(event, deps) {
  assertTestPayments(deps)
  if (event.livemode !== false) throw new CreditError('entitlements_test_event_required')
}

async function purchaseFromSession(session, event, deps) {
  const accountId = session.client_reference_id
  if (!validAccountId(accountId) ||
      typeof deps.validateAccount !== 'function' || await deps.validateAccount(accountId) !== true) {
    throw new CreditError('entitlements_invalid_account')
  }
  const sku = session.metadata.sku
  const credits = getSkuCredits(deps.config, sku)
  const occurredAt = event.created * 1000
  if (!Number.isSafeInteger(event.created) || event.created < 0 || !Number.isSafeInteger(occurredAt) ||
      typeof session.id !== 'string' || !/^cs_test_[A-Za-z0-9_]+$/.test(session.id)) {
    throw new CreditError('entitlements_invalid_stripe_event')
  }
  return { purchaseEventId: `stripe:${session.id}`, source: 'stripe', accountId, sku, credits, occurredAt }
}

async function handleCreditPayment(event, deps) {
  assertTestEvent(event, deps)
  const session = event.data.object
  if (session.mode !== 'payment') throw new CreditError('entitlements_invalid_stripe_event')
  if (session.payment_status !== 'paid') return { skipped: true, reason: 'credits_payment_pending' }

  const purchase = await purchaseFromSession(session, event, deps)
  await deps.grantCredits(purchase)
  return { handled: 'credits_grant' }
}

async function handleRefund(event, charge, purchase, deps) {
  const { amount, amount_refunded: amountRefunded, refunds } = charge
  const policyRequired = 'entitlements_partial_refund_policy_required'
  if (!Number.isSafeInteger(amount) || amount <= 0 ||
      !Number.isSafeInteger(amountRefunded) || amountRefunded <= 0 || amountRefunded > amount ||
      (charge.refunded === true && amountRefunded !== amount)) {
    throw new CreditError(policyRequired)
  }

  if (amountRefunded === amount) {
    const previous = event.data.previous_attributes?.amount_refunded
    const entries = Array.isArray(refunds?.data) ? refunds.data : []
    const priorPartial = (Number.isSafeInteger(previous) && previous > 0 && previous < amount) ||
      entries.some((refund) => Number.isSafeInteger(refund?.amount) &&
        refund.amount > 0 && refund.amount < amount && !['failed', 'canceled'].includes(refund.status))
    const singleFullRefund = refunds?.has_more !== true && entries.length === 1 &&
      entries[0]?.amount === amount && !['failed', 'canceled'].includes(entries[0].status)
    if (!priorPartial && (previous === 0 || singleFullRefund)) return
    if (!priorPartial) throw new CreditError(policyRequired)
  }

  const { partialRefundPolicy } = deps.config
  if (typeof partialRefundPolicy !== 'function') throw new CreditError(policyRequired)
  const grantedCredits = purchase.credits
  const cumulativeCredits = await partialRefundPolicy({
    ...purchase, eventId: event.id, amount, amountRefunded, grantedCredits,
  })
  if (!Number.isSafeInteger(cumulativeCredits) || cumulativeCredits < 0 || cumulativeCredits > grantedCredits) {
    throw new CreditError('entitlements_refund_over_reversal')
  }
  if (typeof deps.applyCumulativeRefund !== 'function') throw new CreditError(policyRequired)
  try {
    await deps.applyCumulativeRefund({ purchaseEventId: purchase.purchaseEventId, cumulativeCredits })
  } catch (error) {
    if (error?.code === 'invalid_cumulative_refund' || error?.message === 'invalid_cumulative_refund') {
      throw new CreditError('invalid_cumulative_refund')
    }
    throw error
  }
  return { handled: 'credits_partial_refund' }
}

async function handleCreditAdjustment(event, charge, deps) {
  const tagged = isCreditObject(charge)
  // Checkout stamps the PaymentIntent so tagged adjustments fail closed even without a runtime.
  if (!tagged && (!deps.config || event.livemode !== false || charge?.invoice)) return
  assertTestEvent(event, deps)
  const paymentIntent = stripeId(charge?.payment_intent)
  if (!paymentIntent && !tagged) return
  if (!paymentIntent) throw new CreditError('entitlements_missing_payment_intent')
  const { data } = await deps.stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 2 })
  if (!tagged && !data.some(isCreditObject)) return
  const [session] = data
  if (data.length !== 1 || !isCreditObject(session) || session.mode !== 'payment' ||
      session.payment_status !== 'paid' || stripeId(session.payment_intent) !== paymentIntent) {
    throw new CreditError('entitlements_invalid_checkout_session')
  }
  const purchase = await purchaseFromSession(session, event, deps)

  const disputeId = event.type === 'charge.refunded' ? undefined : event.data.object.id
  if (event.type !== 'charge.refunded') {
    if (typeof disputeId !== 'string' || disputeId.length > 189 || !/^dp_[A-Za-z0-9_]+$/.test(disputeId)) {
      throw new CreditError('entitlements_invalid_stripe_event')
    }
  }
  if (event.type === 'charge.dispute.closed') {
    // The intake adapter supplies the original purchase to the ledger's SKU resolver.
    await deps.grantCredits({
      ...purchase,
      purchaseEventId: `stripe:${disputeId}:won`,
      originalPurchaseEventId: purchase.purchaseEventId,
    })
    return { handled: 'credits_dispute_won' }
  }

  const reason = event.type === 'charge.refunded' ? 'refund' : 'chargeback'
  if (reason === 'refund') {
    const result = await handleRefund(event, charge, purchase, deps)
    if (result) return result
  }

  // Bind the injected ledger adapter to the same reversal policy.
  if (!['debt', 'clamp'].includes(deps.config?.reversalPolicy)) {
    throw new CreditError('entitlements_reversal_policy_required')
  }
  const reversal = { purchaseEventId: purchase.purchaseEventId, reason }
  // The intake adapter supplies the verified ID to the ledger's reversal resolver.
  if (disputeId !== undefined) reversal.disputeId = disputeId
  await deps.reverseGrant(reversal)
  return { handled: 'credits_reversal' }
}

module.exports = {
  CREDIT_KIND, CreditError, getVerifiedAccount, getCreditBalance, checkCredits,
  createCreditCheckout, isCreditObject, handleCreditPayment, handleCreditAdjustment,
}
