'use strict'

const assert = require('node:assert/strict')
const { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } = require('node:crypto')
const { test } = require('node:test')
const { audience, createPilotEnrollment, createPilotEnrollmentKey } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')

const keyOptions = key => ({ key, dsaEncoding: 'ieee-p1363' })
const ec = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const rejected = { code: 'pilot_enrollment_denied' }

function fixture() {
  const start = 1_790_000_000_000
  let at = start, live = true, issuanceFailure = false
  const binding = { organization: 'pilot-org', project: 'pilot-project', groupId: randomUUID(),
    instanceId: randomUUID(), leaseId: randomUUID(), generationId: randomUUID(), deadline: start + 30 * 60_000 }
  const provider = ec(), worker = createPilotEnrollmentKey()
  const claims = { audience, keySha256: hash(Buffer.from(worker.publicKey,'base64url')), organization: binding.organization,
    project: binding.project, groupId: binding.groupId, instanceId: binding.instanceId,
    issuedAt: start - 1_000, expiresAt: start + 60_000 }
  const nonce = randomBytes(32).toString('hex')
  const challenge = { binding, keySha256: claims.keySha256, nonceSha256: hash(nonce), issuedAt: at, expiresAt: at + 60_000 }
  let consumed = false, issued = 0, inventoryReads = 0

  // Synthetic signed evidence exercises trust and key binding without assigning
  // a claim schema, audience, or proof capability to Salad's real JWT.
  function signedEvidence(overrides = {}, signer = provider) {
    const payload = Buffer.from(JSON.stringify({ ...claims, ...overrides })).toString('base64url')
    return payload + '.' + sign('sha256', Buffer.from(payload), keyOptions(signer.privateKey)).toString('base64url')
  }
  function request({ evidence = signedEvidence(), key = worker, proofBinding = binding, challengeNonce = nonce } = {}) {
    return key.prove({ binding: proofBinding, evidence, nonce: challengeNonce })
  }
  const ports = { binding, now: () => at,
    async verifyIdentity(evidence) {
      const [payload, signature, extra] = evidence.split('.')
      if (extra || !verify('sha256', Buffer.from(payload), keyOptions(provider.publicKey),
        Buffer.from(signature, 'base64url'))) return null
      return JSON.parse(Buffer.from(payload, 'base64url'))
    },
    async verifyInventory(target) { inventoryReads++; assert.deepEqual(target, binding); return live },
    async consume(input) {
      assert.deepEqual(input.binding, challenge.binding)
      assert.match(input.evidenceSha256, /^[a-f0-9]{64}$/)
      if (consumed || input.keySha256 !== challenge.keySha256 || input.nonceSha256 !== challenge.nonceSha256 ||
          input.at >= challenge.expiresAt || input.at - challenge.issuedAt > input.maxChallengeAge) return false
      consumed = true
      return true
    },
    async issue(grant) {
      issued++
      assert.deepEqual(grant.binding, binding)
      assert.equal(hash(grant.publicKey.export({ type: 'spki', format: 'der' })), claims.keySha256)
      assert.equal(grant.expiresAt, Math.min(at + 600_000, binding.deadline))
      if (issuanceFailure) throw Error('sensitive transport error')
      return { expiresAt: grant.expiresAt }
    },
  }
  return { enroll: createPilotEnrollment(ports), ports, binding, nonce, request, signedEvidence, worker,
    state: () => ({ issued, inventoryReads, consumed }), setTime: value => { at = value },
    offline: () => { live = false }, failIssue: () => { issuanceFailure = true } }
}

test('pilot enrollment binds a locally generated key to an exact live instance, with a bounded credential grant', async () => {
  const f = fixture()
  const request = f.request()
  const publicDer = createPublicKey(f.worker.keyForTls()).export({ type: 'spki', format: 'der' })
  assert.equal(request.publicKey, publicDer.toString('base64url'))
  assert.deepEqual(Object.keys(request).sort(), ['evidence','nonce','publicKey','signature'])
  assert.deepEqual(await f.enroll(request), { expiresAt: f.binding.deadline - 20 * 60_000 })
  assert.deepEqual(f.state(), { issued: 1, inventoryReads: 1, consumed: true })
})

test('pilot enrollment rejects incorrect provider, proof, account, group, instance, lease and worker generation', async () => {
  const f = fixture()
  for (const overrides of [{ audience: 'another-service' }, { organization: 'another-org' }, { project: 'another-project' },
    { groupId: randomUUID() }, { instanceId: randomUUID() }, { keySha256: 'a'.repeat(64) }]) {
    await assert.rejects(f.enroll(f.request({ evidence: f.signedEvidence(overrides) })), rejected)
  }
  await assert.rejects(f.enroll(f.request({ evidence: f.signedEvidence({}, ec()) })), rejected)
  await assert.rejects(f.enroll(f.request({ key: createPilotEnrollmentKey() })), rejected)
  for (const field of ['leaseId', 'generationId']) {
    await assert.rejects(f.enroll(f.request({ proofBinding: { ...f.binding, [field]: randomUUID() } })), rejected)
  }
  const original = f.request()
  await assert.rejects(f.enroll({ ...original, evidence: f.signedEvidence({ expiresAt: 1_790_000_060_001 }) }), rejected)
  assert.deepEqual(f.state(), { issued: 0, inventoryReads: 0, consumed: false })
})

test('pilot enrollment closes on invalid or expired evidence, an expired challenge, or an unverified inventory', async () => {
  const f = fixture(), now = f.binding.deadline - 30 * 60_000
  for (const overrides of [{ issuedAt: now + 1 }, { issuedAt: now - 60_001 }, { expiresAt: now }]) {
    await assert.rejects(f.enroll(f.request({ evidence: f.signedEvidence(overrides) })), rejected)
  }
  await assert.rejects(f.enroll(f.request({ challengeNonce: '0'.repeat(64) })), rejected)
  f.setTime(now + 60_000)
  await assert.rejects(f.enroll(f.request({ evidence: f.signedEvidence({ issuedAt: now + 59_000, expiresAt: now + 90_000 }) })), rejected)
  f.setTime(now)
  f.offline()
  await assert.rejects(f.enroll(f.request()), rejected)
  assert.equal(f.state().issued, 0)
  assert.equal(f.state().consumed, false)
})

test('pilot enrollment burns the permit before issuance, even after concurrent requests or a lost response', async () => {
  const f = fixture(), input = f.request()
  const outcomes = await Promise.allSettled([f.enroll(input), f.enroll(input)])
  assert.deepEqual(outcomes.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, rejected.code)
  await assert.rejects(f.enroll(f.request()), rejected)
  assert.equal(f.state().issued, 1)
  const lost = fixture()
  lost.failIssue()
  await assert.rejects(lost.enroll(lost.request()), failure => failure.code === rejected.code && !failure.cause)
  await assert.rejects(lost.enroll(lost.request()), rejected)
  assert.equal(lost.state().issued, 1)
})

test('pilot enrollment requires a verifier and rejects oversized output validity, expiry during checks and abort', async () => {
  const f = fixture(), now = f.binding.deadline - 30 * 60_000
  assert.throws(() => createPilotEnrollment({ ...f.ports, verifyIdentity: null }), { code: 'pilot_enrollment_configuration' })
  const long = createPilotEnrollment({ ...f.ports, async issue({ expiresAt }) { return { expiresAt: expiresAt + 1 } } })
  await assert.rejects(long(f.request()), rejected)
  const expired = fixture()
  const slow = createPilotEnrollment({ ...expired.ports, async verifyInventory() { expired.setTime(now + 60_000); return true } })
  await assert.rejects(slow(expired.request()), rejected)
  const abort = new AbortController()
  abort.abort()
  await assert.rejects(expired.enroll(expired.request(),abort.signal), rejected)
  assert.equal(expired.state().consumed, false)
})
