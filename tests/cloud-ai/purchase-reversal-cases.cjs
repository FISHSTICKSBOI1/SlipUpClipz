'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')
const { createCloudAiRuntimeFromEnv } = require('../../netlify/lib/cloud-ai/runtime.cjs')

function* permutations(steps) {
  if (!steps.length) yield ''
  for (let i = 0; i < steps.length; i++) {
    for (const rest of permutations(steps.slice(0, i) + steps.slice(i + 1))) yield steps[i] + rest
  }
}

async function purchaseReversalCases(t, { admin, migrator, config, repos, env, admission, at }) {
  const stripe = { vendor: 'stripe', environment: 'test', applicationId: 'test-app', productId: 'ten',
    currency: 'USD', quantity: 1, amountMinor: 1000 }
  const store = { ...stripe, vendor: 'microsoft-store', fulfilled: true }
  await migrator.query(`INSERT INTO cloud_ai.catalog_skus VALUES
    ('stripe','test','test-app','ten','USD',1000,10,true),
    ('microsoft-store','test','test-app','ten','USD',1000,10,true)`)
  const purchases = new Map(), wins = new Map()
  const creditIntake = {
    resolveSku: ({ purchaseEventId }) => purchases.get(purchaseEventId)?.mapping ?? {
      ...stripe, originalPurchaseEventId: wins.get(purchaseEventId),
    },
    resolveReversal: ({ purchaseEventId, reason }) => {
      const p = purchases.get(purchaseEventId)
      return p && { ...p.mapping, owner: p.owner, credits: 10, occurredAt: at,
        ...(reason === 'chargeback' && { disputeId: p.disputeId }) }
    },
  }
  const repo = createPostgresRepository({ config, creditIntake })
  const clamp = createPostgresRepository({ config, creditIntake: { ...creditIntake, reversalPolicy: 'clamp' } })
  const runtime = createCloudAiRuntimeFromEnv(env, { creditIntake })
  repos.push(repo, clamp, runtime)

  function fixture(name, source = 'stripe') {
    const owner = `cap-${name}`, purchaseEventId = `${source}:${owner}`
    const disputeId = `dispute-${name}`, wonId = `stripe:${disputeId}:won`
    const details = { owner, mapping: source === 'stripe' ? stripe : store, disputeId }
    purchases.set(purchaseEventId, details)
    if (source === 'stripe') wins.set(wonId, purchaseEventId)
    const grant = (port = repo, id = purchaseEventId) => port.grantCredits({
      purchaseEventId: id, source, accountId: owner, sku: 'ten', credits: 10, occurredAt: at,
    })
    return { owner, purchaseEventId, wonId, details, grant,
      win: (port = repo) => grant(port, wonId),
      reverse: (reason, port = repo) => port.reverseGrant({ purchaseEventId, reason }),
      refund: (cumulativeCredits, port = repo) => port.applyCumulativeRefund({ purchaseEventId, cumulativeCredits }),
    }
  }
  const rows = async id => (await admin.query(`SELECT r.reversal_id, r.credits::int AS requested,
    COALESCE(r.intake_reason,'refund') AS reason, a.applied_credits::int AS applied, a.capped,
    a.clawed_back::int AS clawed, a.debt_recorded::int AS debt, e.credits::int AS emitted
    FROM cloud_ai.purchase_reversals r LEFT JOIN cloud_ai.reversal_applications a USING(reversal_id)
    LEFT JOIN cloud_ai.account_events e ON e.kind='credits.reversed' AND e.subject_id=r.reversal_id
    WHERE r.purchase_line_id=$1 ORDER BY r.arrival_order`, [id])).rows
  const wallet = async owner => (await admin.query(`SELECT balance::int, held::int, debt::int, spending_frozen
    FROM cloud_ai.accounts WHERE account_id=$1`, [owner])).rows[0]
  const grants = async owner => (await admin.query(`SELECT p.intake_key AS id, l.credits::int
    FROM cloud_ai.ledger_entries l JOIN cloud_ai.purchase_events p USING (purchase_event_id)
    WHERE l.account_id=$1 AND l.kind='purchase' ORDER BY p.reinstates_line NULLS FIRST`, [owner])).rows

  await t.test('cumulative refunds validate input, deduplicate capped and pending targets, and use the runtime port', async () => {
    const p = fixture('api')
    for (const invalid of [-1, 2.5, Infinity, NaN, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(p.refund(invalid, runtime), { code: 'invalid_cumulative_refund' })
    }
    assert.deepEqual(await p.refund(0, runtime), { reversalId: null, appliedCredits: 0, duplicate: true })
    const first = await p.refund(3, runtime)
    assert.deepEqual(first, { reversalId: first.reversalId, appliedCredits: 0, duplicate: false })
    assert.deepEqual(await p.refund(3, runtime), { ...first, duplicate: true })
    assert.equal((await rows(p.purchaseEventId))[0].applied, null)
    await p.grant()
    const second = await p.refund(7, runtime)
    assert.equal(second.appliedCredits, 4)
    assert.deepEqual(await p.refund(7, runtime), { ...second, appliedCredits: 0, duplicate: true })
    await assert.rejects(p.refund(3, runtime), { code: 'invalid_cumulative_refund' })
    const capped = await p.refund(11, runtime)
    assert.equal(capped.appliedCredits, 3)
    assert.deepEqual(await p.refund(11, runtime), { ...capped, appliedCredits: 0, duplicate: true })
    const exhausted = await p.refund(12, runtime)
    assert.equal(exhausted.appliedCredits, 0)
    assert.deepEqual(await p.refund(12, runtime), { ...exhausted, duplicate: true })
    assert.deepEqual((await rows(p.purchaseEventId)).map(r => [r.requested, r.applied, r.capped]),
      [[3, 3, false], [4, 4, false], [4, 3, true], [1, 0, true]])
    await assert.rejects(runtime.applyCumulativeRefund({ purchaseEventId: 'stripe:unknown-purchase', cumulativeCredits: 1 }),
      { code: 'reversal_unresolved' })
  })

  await t.test('only the verified dispute win can restore a chargeback', async () => {
    const p = fixture('match')
    const unrelatedWin = 'stripe:wrong-dispute:won'
    wins.set(unrelatedWin, p.purchaseEventId)
    await p.grant()
    await p.refund(3)
    await p.grant(repo, unrelatedWin)
    await p.reverse('chargeback')
    assert.deepEqual(await grants(p.owner), [{ id: p.purchaseEventId, credits: 10 }])
    await p.win()
    assert.deepEqual(await grants(p.owner), [{ id: p.purchaseEventId, credits: 10 }, { id: p.wonId, credits: 7 }])

    const unbound = fixture('unbound')
    delete unbound.details.disputeId
    await unbound.grant()
    await unbound.reverse('chargeback')
    await unbound.win()
    assert.deepEqual(await grants(unbound.owner), [{ id: unbound.purchaseEventId, credits: 10 }])
  })

  await t.test('spent credits follow the injected debt or clamp policy under the same cap', async () => {
    for (const [port, debt] of [[repo, 6], [clamp, 0]]) {
      const p = fixture(`spent-${debt}`)
      await p.grant(port)
      const input = await admission(p.owner, `cap-spent-job-${debt}`)
      input.policy = { ...input.policy, creditsPerJob: 6 }
      const job = await port.admit(input)
      const workerId = randomUUID()
      const running = await port.claim({ id: job.id, workerId, policy: input.policy, at })
      await port.markDispatch({ id: job.id, executionId: running.executionId, workerId, at })
      assert.equal(await port.complete({ id: job.id, at, ack: {
        executionId: running.executionId, terminal: true, durable: true, fenced: true,
      } }), true)
      const write = await port.beginWrite({ id: job.id, policy: input.policy, at })
      await port.closeWrite({ id: job.id, writeId: write.id, at })
      const settled = await port.settle({ id: job.id, at, status: 'succeeded', writeId: write.id, outputExpiresAt: at + 60000 })
      assert.equal(settled.status, 'succeeded')

      await p.refund(3, port)
      await p.reverse('chargeback', port)
      assert.deepEqual(await wallet(p.owner), { balance: 0, held: 0, debt, spending_frozen: debt > 0 })
      await p.win(port)
      await p.reverse('refund', port)
      assert.deepEqual(await wallet(p.owner), { balance: 1, held: 0, debt: 0, spending_frozen: false })
      assert.deepEqual((await rows(p.purchaseEventId)).map(r => [r.applied, r.clawed, r.debt, r.capped]),
        [[3, 3, 0, false], [7, 1, debt, true], [0, 0, 0, true]])
      assert.deepEqual(await grants(p.owner), [{ id: p.purchaseEventId, credits: 10 }, { id: p.wonId, credits: 1 + debt }])
    }
  })

  await t.test('concurrent calls on independent pools post each purchase, reversal, and win at most once', async () => {
    const p = fixture('race')
    const pairs = [
      [p.grant(repo), p.grant(runtime)],
      [p.reverse('chargeback', repo), p.reverse('chargeback', runtime)],
      [p.win(repo), p.win(runtime)],
      [p.reverse('refund', repo), p.reverse('refund', runtime)],
    ]
    const [replays, partialAttempts] = await Promise.all([
      Promise.all(pairs.map(pair => Promise.all(pair))),
      Promise.allSettled([p.refund(3, repo), p.refund(3, runtime)]),
    ])
    for (const pair of replays) {
      assert.deepEqual(pair.map(r => r.duplicate).sort(), [false, true])
      assert.equal(pair[0].grantId ?? pair[0].reversalId, pair[1].grantId ?? pair[1].reversalId)
    }
    const applied = await rows(p.purchaseEventId)
    const postedPartials = partialAttempts.filter(r => r.status === 'fulfilled' && !r.value.duplicate)
    assert.ok(postedPartials.length <= 1)
    for (const failure of partialAttempts.filter(r => r.status === 'rejected')) {
      assert.equal(failure.reason.code, 'invalid_cumulative_refund')
    }
    assert.equal(applied.length, 2 + postedPartials.length)
    assert.equal(applied.reduce((sum, r) => sum + r.applied, 0), 10)
    const restored = (await grants(p.owner)).find(g => g.id === p.wonId)?.credits ?? 0
    assert.ok(restored === 0 || restored === applied.find(r => r.reason === 'chargeback').applied)
    assert.deepEqual(await wallet(p.owner), { balance: restored, held: 0, debt: 0, spending_frozen: false })

    const partial = fixture('race-partial')
    await partial.grant()
    const results = await Promise.allSettled([partial.refund(3, repo), partial.refund(3, runtime),
      partial.refund(7, repo), partial.refund(7, runtime)])
    assert.deepEqual(results.slice(2).map(r => r.value.duplicate).sort(), [false, true])
    for (const failure of results.filter(r => r.status === 'rejected')) {
      assert.equal(failure.reason.code, 'invalid_cumulative_refund')
    }
    const refunds = await rows(partial.purchaseEventId)
    assert.equal(refunds.reduce((sum, r) => sum + r.applied, 0), 7)
    assert.equal(refunds.length, results.filter(r => r.status === 'fulfilled' && !r.value.duplicate).length)
    assert.equal(results.filter(r => r.status === 'fulfilled').reduce((sum, r) => sum + r.value.appliedCredits, 0), 7)
    assert.deepEqual(await wallet(partial.owner), { balance: 3, held: 0, debt: 0, spending_frozen: false })
  })

  await t.test('all 720 Stripe and 24 Store arrival orders enforce the cap and preserve replay IDs', async () => {
    async function check(order, source) {
      const p = fixture(`perm-${order}`, source)
      const expected = []
      const steps = { g: p.grant, f: () => p.reverse('refund'), c: () => p.reverse('chargeback'),
        s: () => p.reverse('store_revoked'), w: p.win }
      let refunded = 0, remaining = 10, chargeback = 0, restored = 0
      let granted = false, won = false, fullRefund = false
      for (const step of order) {
        const target = step === '3' || step === '7' ? Number(step) : null
        const call = target === null ? steps[step] : () => p.refund(target)
        if (target !== null && target < refunded) {
          await assert.rejects(call(), { code: 'invalid_cumulative_refund' })
          continue
        }
        const result = await call()
        assert.equal(result.duplicate, false, order)
        const replay = await call()
        assert.deepEqual(replay, { ...result, ...(target !== null && { appliedCredits: 0 }), duplicate: true }, order)
        if (step === 'g') granted = true
        if (step === 'w') won = true
        if (step !== 'g' && step !== 'w') {
          const requested = target === null ? 10 : target - refunded
          if (step === 'f') fullRefund = true
          if (step === 'f' || target !== null) refunded += requested
          const applied = Math.min(remaining, requested)
          remaining -= applied
          if (step === 'c') chargeback = applied
          if (target !== null) assert.equal(result.appliedCredits, granted ? applied : 0, order)
          expected.push({ reversal_id: result.reversalId, requested, applied, capped: applied < requested,
            reason: ({ c: 'chargeback', s: 'store_revoked' })[step] ?? 'refund',
            clawed: applied, debt: 0, emitted: applied })
        }
        if (granted && won && !fullRefund) restored = chargeback
      }
      return { p, expected, remaining, restored, order }
    }

    for (const [source, steps, count] of [['stripe', 'gfcw37', 720], ['msstore', 'gs37', 24]]) {
      const orders = [...permutations(steps)]
      assert.equal(orders.length, count)
      for (let i = 0; i < orders.length; i += 6) {
        const results = await Promise.allSettled(orders.slice(i, i + 6).map(order => check(order, source)))
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason
          const { p, expected, remaining, restored, order } = result.value
          assert.deepEqual(await rows(p.purchaseEventId), expected, order)
          assert.deepEqual(await grants(p.owner), [{ id: p.purchaseEventId, credits: 10 },
            ...(restored ? [{ id: p.wonId, credits: restored }] : [])], order)
          assert.deepEqual(await wallet(p.owner), { balance: remaining + restored, held: 0, debt: 0,
            spending_frozen: false }, order)
        }
      }
    }
  })
}

module.exports = { purchaseReversalCases }
