'use strict'

const { pilotSetting, isPilotImage } = require('./pilot-config.cjs')
const { fail } = require('./domain.cjs')
const { requestDigest } = require('./references.cjs')

const policies = new WeakSet()
const digest = /^[a-f0-9]{64}$/
const account = /^pilot_[a-f0-9]{64}$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const group = /^slipupclipz-cloud-desktop-synthetic-[a-z0-9-]{1,24}$/
const configuration = () => Error('invalid_synthetic_pilot_configuration')
const deny = () => fail('synthetic_fixture_denied', 403)

function assertPilotEnvironment() {
  if (!['development','test'].includes(process.env.NODE_ENV ?? 'development') ||
      process.env.CONTEXT || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME) throw configuration()
}

// Supplied only by the isolated control host, never derived from a job or request.
function createSyntheticPilotPolicy({ deployment, target, fixtures } = {}) {
  assertPilotEnvironment()
  if (deployment !== 'isolated-synthetic-pilot' || target?.organization !== pilotSetting('saladOrganization') ||
      target.project !== pilotSetting('saladProject') || !group.test(target.group ?? '') || !uuid.test(target.id ?? '') ||
      !isPilotImage(target.image ?? '') || !Array.isArray(fixtures) || fixtures.length < 1 || fixtures.length > 12) {
    throw configuration()
  }
  const { group: groupName, id, image: imageDigest } = target
  const approved = new Map()
  for (const fixture of fixtures) {
    const { owner, referenceSha256, promptDigest } = fixture ?? {}
    if (typeof owner !== 'string' || !account.test(owner) ||
        ![referenceSha256,promptDigest].every(value => typeof value === 'string' && digest.test(value))) {
      throw configuration()
    }
    const pairs = approved.get(owner) ?? []
    if (pairs.some(pair => pair.referenceSha256 === referenceSha256 && pair.promptDigest === promptDigest)) throw configuration()
    pairs.push({ referenceSha256, promptDigest })
    approved.set(owner, pairs)
  }
  if (approved.size > 2) throw configuration()

  const policy = Object.freeze({
    accounts: Object.freeze([...approved.keys()]),
    assertTarget(candidate) {
      assertPilotEnvironment()
      if (candidate?.organization !== pilotSetting('saladOrganization') || candidate.project !== pilotSetting('saladProject') ||
          candidate.group !== groupName || candidate.id !== id || candidate.image !== imageDigest) throw configuration()
    },
    assertFixture(owner, referenceSha256, promptDigest) {
      if (!approved.get(owner)?.some(pair => pair.referenceSha256 === referenceSha256 && pair.promptDigest === promptDigest)) deny()
    },
    assertReference(owner, referenceSha256) {
      if (!approved.get(owner)?.some(pair => pair.referenceSha256 === referenceSha256)) deny()
    },
    assertPrompt(owner, input) {
      if (!approved.get(owner)?.some(pair => pair.promptDigest === requestDigest(input))) deny()
    },
  })
  policies.add(policy)
  return policy
}

// The trusted pilot supervisor must supply evidence of direct process exit and
// the durable launch fence. This is intentionally a separate receipt class.
function createSyntheticExitVerifier(verifyExit) {
  if (typeof verifyExit !== 'function') throw configuration()
  return async (binding, { signal } = {}) => {
    const ids = ['jobId','executionId','workerId','hostGeneration','epoch']
    if (signal?.aborted || !ids.every(field => typeof binding?.[field] === 'string' && uuid.test(binding[field]))) return false
    const exit = await verifyExit(binding, { signal })
    if (signal?.aborted || exit?.kind !== 'synthetic-direct-process-v1' || exit.exited !== true ||
        exit.launchFenced !== true || !Number.isSafeInteger(exit.exitCode) ||
        (binding.state === 'succeeded' && exit.exitCode !== 0) || !uuid.test(exit.receiptId ?? '') ||
        ![...ids,'state','resultHash'].every(field =>
          exit[field] === binding[field])) return false
    return { receiptId: exit.receiptId }
  }
}

module.exports = { createSyntheticPilotPolicy, createSyntheticExitVerifier, isSyntheticPilotPolicy: policy => policies.has(policy) }
