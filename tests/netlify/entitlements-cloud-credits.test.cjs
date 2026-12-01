'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { getCommerceStore, saveLicenseRecord } = require('../../netlify/lib/storage.cjs')
const { createCheckoutSession } = require('../../netlify/functions/create-checkout.cjs')
const { handleStripeWebhook } = require('../../netlify/functions/stripe-webhook.cjs')
const { getBalance } = require('../../netlify/functions/cloud-credits-balance.cjs')
const { checkCredits, createCreditCheckout } = require('../../netlify/lib/entitlements/cloud-credits.cjs')
const config = require('../../netlify/lib/entitlements/cloud-credits-dev-fixture.cjs')

const accountId = '11111111-1111-4111-8111-111111111111'
const otherAccount = '22222222-2222-4222-8222-222222222222'
const sku = 'placeholder-dev-pack'
const stripeKey = 'sk_test_placeholder'
const siteUrl = 'https://example.invalid'
const metadata = { kind: 'cloud_credits', sku }
const session = {
  id: 'cs_test_placeholder', mode: 'payment', payment_status: 'paid',
  client_reference_id: accountId, metadata, payment_intent: 'pi_placeholder',
}
const charge = {
  id: 'ch_placeholder', payment_intent: 'pi_placeholder', refunded: true,
  amount: 100, amount_refunded: 100, refunds: { data: [{ amount: 100 }] },
}
const verifySession = async () => ({ accountId })

const dir = mkdtempSync(join(tmpdir(), 'entitlements-credits-'))
const previous = Object.fromEntries(
  ['NETLIFY_DEV', 'COMMERCE_DEV_DIR', 'SITE_ID'].map((key) => [key, process.env[key]]),
)
test.before(() => {
  delete process.env.SITE_ID
  Object.assign(process.env, { NETLIFY_DEV: 'true', COMMERCE_DEV_DIR: dir })
})
test.after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

function notification(type, object) {
  return { id: `evt_${randomUUID()}`, type, created: 1700000000, livemode: false, data: { object } }
}

function refundEvent(amountRefunded, previous) {
  const { refunds, ...baseCharge } = charge
  const event = notification('charge.refunded', {
    ...baseCharge, refunded: amountRefunded === charge.amount, amount_refunded: amountRefunded,
  })
  if (previous !== undefined) event.data.previous_attributes = { amount_refunded: previous }
  return event
}

function webhookFixture(overrides = {}) {
  const grants = new Map()
  const attempts = []
  const reversals = []
  const refundDeltas = []
  const refundTotals = new Map()
  const lookups = []
  const credits = {
    stripeKey,
    config: { ...config, reversalPolicy: 'debt' },
    validateAccount: async (id) => id === accountId,
    grantCredits: async (purchase) => {
      const id = purchase.purchaseEventId
      attempts.push(id)
      const duplicate = grants.has(id)
      if (!duplicate) grants.set(id, purchase)
      return { grantId: id, duplicate }
    },
    reverseGrant: async (reversal) => { reversals.push(reversal) },
    applyCumulativeRefund: async ({ purchaseEventId, cumulativeCredits }) => {
      const previous = refundTotals.get(purchaseEventId) ?? 0
      const total = Math.max(previous, cumulativeCredits)
      refundTotals.set(purchaseEventId, total)
      refundDeltas.push(total - previous)
    },
    ...overrides,
  }
  const stripe = {
    webhooks: { constructEvent: (raw, signature, secret) => {
      assert.equal(signature, 'fake-signature')
      assert.equal(secret, 'fake-secret')
      return JSON.parse(raw)
    } },
    checkout: { sessions: { list: async (query) => {
      lookups.push(query)
      return { data: [session] }
    } } },
    charges: { retrieve: async () => charge },
  }
  const deliver = (event, signature = 'fake-signature') => handleStripeWebhook({
    httpMethod: 'POST', headers: { 'stripe-signature': signature }, body: JSON.stringify(event),
  }, { webhookSecret: 'fake-secret', stripe, credits })
  return { deliver, grants, attempts, reversals, lookups, credits, refundDeltas }
}

async function eventRecord(event) {
  return (await getCommerceStore()).getJSON(`stripe-event:${event.id}`)
}

test('1. Balance uses the verified session account and rejects an unauthenticated request', async () => {
  const event = { httpMethod: 'GET', body: JSON.stringify({ accountId: otherAccount }) }
  const readBalance = async (input) => {
    assert.deepEqual(input, { accountId })
    return { available: 3 }
  }
  const result = await getBalance(event, { verifySession, readBalance })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(JSON.parse(result.body), { available: 3 })
  assert.equal((await getBalance(event, { verifySession: async () => null, readBalance })).statusCode, 401)
})

test('2. Explicit credits checkout uses the verified account and injected test SKU', async () => {
  const stripe = { checkout: { sessions: { create: async (params) => {
    assert.equal(params.mode, 'payment')
    assert.deepEqual(params.metadata, metadata)
    assert.deepEqual(params.payment_intent_data, { metadata })
    assert.equal(params.client_reference_id, accountId)
    assert.deepEqual(params.line_items, [{ price: 'price_placeholder_dev_pack', quantity: 1 }])
    return { url: siteUrl }
  } } } }
  const checkout = (requestedSku) => createCheckoutSession({
    httpMethod: 'POST', body: JSON.stringify({ kind: 'cloud_credits', sku: requestedSku, accountId: otherAccount }),
  }, { stripe, credits: { verifySession, config, stripeKey, siteUrl } })
  assert.deepEqual(JSON.parse((await checkout(sku)).body), { url: siteUrl })
  assert.equal((await checkout('toString')).statusCode, 400)
})

test('3. Verified paid checkout grants once for distinct webhook events with the same purchase ID', async () => {
  const { deliver, grants, attempts } = webhookFixture()
  const first = notification('checkout.session.completed', session)
  assert.equal((await deliver(first, 'invalid')).statusCode, 400)
  assert.equal(await eventRecord(first) ?? null, null)
  assert.equal((await deliver(first)).statusCode, 200)
  assert.equal((await deliver(first)).statusCode, 200)
  assert.equal((await deliver(notification('checkout.session.async_payment_succeeded', session))).statusCode, 200)
  assert.deepEqual(attempts, ['stripe:cs_test_placeholder', 'stripe:cs_test_placeholder'])
  assert.deepEqual([...grants.values()], [{
    purchaseEventId: 'stripe:cs_test_placeholder', source: 'stripe', accountId, sku,
    credits: 10, occurredAt: 1700000000000,
  }])
})

test('3. Unpaid checkout waits for async success and rejects an unrecognized account', async () => {
  const { deliver, grants } = webhookFixture()
  assert.equal((await deliver(notification('checkout.session.completed', { ...session, payment_status: 'unpaid' }))).statusCode, 200)
  assert.equal(grants.size, 0)
  const invalid = notification('checkout.session.async_payment_succeeded', { ...session, client_reference_id: otherAccount })
  assert.equal((await deliver(invalid)).statusCode, 500)
  assert.equal((await eventRecord(invalid)).error, 'entitlements_invalid_account')
  assert.equal(grants.size, 0)
  assert.equal((await deliver(notification('checkout.session.async_payment_succeeded', session))).statusCode, 200)
  assert.equal(grants.size, 1)
})

test('4. Full refund and chargeback reverse the purchase and a won dispute re-grants', async () => {
  const { deliver, grants, reversals, lookups } = webhookFixture()
  const dispute = { id: 'dp_placeholder', charge: charge.id }
  assert.equal((await deliver(notification('charge.refunded', charge))).statusCode, 200)
  assert.equal((await deliver(notification('charge.dispute.created', dispute))).statusCode, 200)
  assert.equal((await deliver(notification('charge.dispute.closed', { ...dispute, status: 'won' }))).statusCode, 200)
  assert.deepEqual(reversals, ['refund', 'chargeback'].map((reason) => ({
    purchaseEventId: 'stripe:cs_test_placeholder', reason,
  })))
  assert.deepEqual([...grants.keys()], ['stripe:dp_placeholder:won'])
  assert.deepEqual(lookups, Array(3).fill({ payment_intent: 'pi_placeholder', limit: 2 }))
})

test('4. Partial refund remains retryable until an injected policy handles it', async () => {
  const { deliver, credits, reversals } = webhookFixture()
  const event = notification('charge.refunded', { ...charge, refunded: false, amount: 100, amount_refunded: 25 })
  assert.equal((await deliver(event)).statusCode, 500)
  assert.equal((await eventRecord(event)).error, 'entitlements_partial_refund_policy_required')
  let calls = 0
  credits.config.partialRefundPolicy = async (input) => {
    assert.equal(input.eventId, event.id)
    assert.equal(input.amountRefunded, 25)
    calls++
    return 0
  }
  assert.equal((await deliver(event)).statusCode, 200)
  assert.equal((await eventRecord(event)).status, 'completed')
  assert.equal(calls, 1)
  assert.deepEqual(reversals, [])
})

test('Partial then full refunds without a policy both fail and stay retryable', async () => {
  const { deliver, reversals, refundDeltas } = webhookFixture()
  for (const event of [refundEvent(25, 0), refundEvent(100, 25)]) {
    assert.equal((await deliver(event)).statusCode, 500)
    const record = await eventRecord(event)
    assert.equal(record.error, 'entitlements_partial_refund_policy_required')
    assert.equal(record.status, 'failed')
  }
  assert.deepEqual(reversals, [])
  assert.deepEqual(refundDeltas, [])
})

test('Partial then full refunds apply a cumulative policy target capped at the grant', async () => {
  const inputs = []
  const { deliver, credits, reversals, refundDeltas } = webhookFixture()
  credits.config.partialRefundPolicy = async ({ amount, amountRefunded, grantedCredits }) => {
    inputs.push({ amount, amountRefunded, grantedCredits })
    return Math.floor(grantedCredits * amountRefunded / amount)
  }
  const full = refundEvent(100)
  full.data.object.refunds = { data: [{ amount: 75 }, { amount: 25 }] }
  for (const event of [refundEvent(25, 0), full]) assert.equal((await deliver(event)).statusCode, 200)
  assert.deepEqual(inputs, [
    { amount: 100, amountRefunded: 25, grantedCredits: 10 },
    { amount: 100, amountRefunded: 100, grantedCredits: 10 },
  ])
  assert.deepEqual(refundDeltas, [2, 8])
  assert.deepEqual(reversals, [])
})

test('A policy target above the grant or outside the safe integer range fails before reversal', async () => {
  const { deliver, credits, reversals, refundDeltas } = webhookFixture()
  for (const value of [11, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1, '5', undefined]) {
    credits.config.partialRefundPolicy = async () => value
    const event = refundEvent(25, 0)
    assert.equal((await deliver(event)).statusCode, 500)
    const record = await eventRecord(event)
    assert.equal(record.error, 'entitlements_refund_over_reversal')
    assert.equal(record.status, 'failed')
  }
  assert.deepEqual(reversals, [])
  assert.deepEqual(refundDeltas, [])
})

test('A first full refund proven by either history field reverses the whole grant once', async () => {
  for (const event of [refundEvent(100, 0), notification('charge.refunded', charge)]) {
    const { deliver, reversals, refundDeltas } = webhookFixture()
    assert.equal((await deliver(event)).statusCode, 200)
    assert.equal((await deliver(event)).statusCode, 200)
    assert.deepEqual(reversals, [{ purchaseEventId: 'stripe:cs_test_placeholder', reason: 'refund' }])
    assert.deepEqual(refundDeltas, [])
  }
})

test('Unknown full refund history fails closed even with a policy configured', async () => {
  const { deliver, credits, reversals, refundDeltas } = webhookFixture()
  let calls = 0
  credits.config.partialRefundPolicy = async () => { calls++; return 10 }
  const event = refundEvent(100)
  assert.equal((await deliver(event)).statusCode, 500)
  const record = await eventRecord(event)
  assert.equal(record.error, 'entitlements_partial_refund_policy_required')
  assert.equal(record.status, 'failed')
  assert.equal(calls, 0)
  assert.deepEqual(reversals, [])
  assert.deepEqual(refundDeltas, [])
})

test('A positive partial refund target stays retryable without a cumulative ledger adapter', async () => {
  const { deliver, credits, reversals } = webhookFixture({ applyCumulativeRefund: undefined })
  credits.config.partialRefundPolicy = async () => 2
  const event = refundEvent(25, 0)
  assert.equal((await deliver(event)).statusCode, 500)
  const record = await eventRecord(event)
  assert.equal(record.error, 'entitlements_partial_refund_policy_required')
  assert.equal(record.status, 'failed')
  assert.deepEqual(reversals, [])
})

test('Refund sequences stay within the grant for repeated, decreasing, and invalid policy targets', async () => {
  const policies = [
    undefined,
    () => 0,
    ({ grantedCredits }) => grantedCredits,
    ({ amountRefunded }) => amountRefunded === 25 ? 8 : 2,
    ({ amountRefunded }) => amountRefunded === 100 ? 11 : 3,
  ]
  const sequences = [
    [[25, 0], [50, 25], [100, 50]],
    [[100, 50], [50, 25], [25, 0]],
    [[25, 0], [25, 0], [100, 25], [100, 25]],
  ]
  for (const policy of policies) {
    for (const sequence of sequences) {
      const { deliver, credits, reversals, refundDeltas } = webhookFixture()
      credits.config.partialRefundPolicy = policy
      for (const [amountRefunded, previous] of sequence) {
        const event = refundEvent(amountRefunded, previous)
        const invalid = policy === policies.at(-1) && amountRefunded === 100
        assert.equal((await deliver(event)).statusCode, !policy || invalid ? 500 : 200)
        assert.equal(reversals.length, 0)
        assert.ok(refundDeltas.reduce((sum, delta) => sum + delta, 0) <= 10)
      }
    }
  }
})

test('5. Reversal requires an explicit debt or clamp policy', async () => {
  const { deliver, credits, reversals } = webhookFixture({ config: { ...config } })
  const event = notification('charge.refunded', charge)
  assert.equal((await deliver(event)).statusCode, 500)
  assert.equal((await eventRecord(event)).error, 'entitlements_reversal_policy_required')
  assert.deepEqual(reversals, [])
  credits.config.reversalPolicy = 'clamp'
  assert.equal((await deliver(event)).statusCode, 200)
  assert.equal(reversals.length, 1)
})

test('6. Insufficient credits check reads the balance without side effects', async () => {
  const deps = Object.freeze({ readBalance: async () => Object.freeze({ available: 2 }) })
  assert.deepEqual(await checkCredits(accountId, 3, deps), { ok: false, reason: 'insufficient_credits' })
  assert.deepEqual(await checkCredits(accountId, 2, deps), { ok: true })
})

test('7. A failed grant retries after the event claim with the same purchase ID', async () => {
  const { deliver, grants, credits } = webhookFixture()
  const grant = credits.grantCredits
  const attempted = []
  credits.grantCredits = async (purchase) => {
    attempted.push(purchase.purchaseEventId)
    if (attempted.length === 1) throw Error('simulated grant failure')
    return grant(purchase)
  }
  const event = notification('checkout.session.completed', session)
  assert.equal((await deliver(event)).statusCode, 500)
  assert.equal((await eventRecord(event)).status, 'failed')
  assert.equal((await deliver(event)).statusCode, 200)
  assert.equal((await eventRecord(event)).status, 'completed')
  assert.deepEqual(attempted, ['stripe:cs_test_placeholder', 'stripe:cs_test_placeholder'])
  assert.equal(grants.size, 1)
})

test('7. An abandoned event claim remains retryable and a stale claim is recovered', async () => {
  const { deliver, grants } = webhookFixture()
  const event = notification('checkout.session.completed', session)
  const store = await getCommerceStore()
  const key = `stripe-event:${event.id}`
  const claim = { status: 'processing', claimToken: 'abandoned' }
  await store.setJSON(key, { ...claim, claimedAt: new Date().toISOString() })
  assert.equal((await deliver(event)).statusCode, 503)
  assert.equal(grants.size, 0)
  await store.setJSON(key, { ...claim, claimedAt: new Date(0).toISOString() })
  assert.equal((await deliver(event)).statusCode, 200)
  assert.equal((await eventRecord(event)).status, 'completed')
  assert.deepEqual([...grants.keys()], ['stripe:cs_test_placeholder'])
})

test('Live Stripe key is refused even when the production flag is set', async () => {
  for (const [allowProductionPayments, expected] of [
    [false, 'entitlements_test_key_required'],
    [true, 'entitlements_live_payments_not_authorized'],
  ]) {
    const live = { stripeKey: 'sk_live_placeholder', config: { ...config, allowProductionPayments } }
    await assert.rejects(createCreditCheckout({ accountId, sku }, live), { message: expected })
    const { deliver, grants } = webhookFixture(live)
    const event = notification('checkout.session.completed', session)
    assert.equal((await deliver(event)).statusCode, 500)
    assert.equal((await eventRecord(event)).error, expected)
    assert.equal(grants.size, 0)
  }
})

test('Pro checkout and subscription webhook follow the existing paths with zero credits', async () => {
  const previous = { STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY, STRIPE_PRICE_ID: process.env.STRIPE_PRICE_ID }
  Object.assign(process.env, { STRIPE_SECRET_KEY: 'sk_live_placeholder', STRIPE_PRICE_ID: 'price_pro_placeholder' })
  try {
    const stripe = { checkout: { sessions: { create: async (params) => {
      assert.equal(params.mode, 'subscription')
      assert.equal(params.line_items[0].price, 'price_pro_placeholder')
      return { url: siteUrl }
    } } } }
    const result = await createCheckoutSession({ httpMethod: 'POST', body: '{}' }, { stripe })
    assert.equal(result.statusCode, 200)

    const licenseKey = 'SLIP-TEST-PRO1-TEST'
    const subscription = 'sub_placeholder_pro'
    await saveLicenseRecord({ licenseKey, stripeSubscriptionId: subscription, emailSent: true })
    const { deliver, grants } = webhookFixture()
    const event = notification('checkout.session.completed', { mode: 'subscription', subscription })
    assert.equal((await deliver(event)).statusCode, 200)
    assert.equal((await eventRecord(event)).reason, 'license-already-issued')
    assert.equal(grants.size, 0)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
