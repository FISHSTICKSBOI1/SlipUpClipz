'use strict'

// Usage: node salad-watchdog-rehearsal.cjs GROUP GROUP_ID LEASE_ID DEADLINE_MS PRIVATE_PEM PUBLIC_PEM RECEIPT_JSON --never-started
// Use an ACL-restricted rehearsal signing key and a receipt path that does not yet exist.

const { createPrivateKey, createPublicKey } = require('node:crypto')
const { lstat, readFile, writeFile } = require('node:fs/promises')
const { setTimeout: sleep } = require('node:timers/promises')
const { createRetirementSigner, createRetirementVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')
const { emptyStopped, groupName, uuid } = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')
const { maskedPrompt, saladApi, exactGroup, image, readDpapiSecret } = require('./salad-pilot-group.cjs')

const observationInterval = 15_000
const progress = { stage: 'setup' }
class MissingGroupBeforeStop extends Error {}

function validateTarget(target, neverStarted) {
  if (!neverStarted || !groupName.test(target.group ?? '') || !uuid.test(target.groupId ?? '') ||
      !uuid.test(target.leaseId ?? '') || target.image !== image ||
      !Number.isSafeInteger(target.deadline) || target.deadline <= 0) throw Error('rehearsal binding')
}

async function rehearse({ target, neverStarted, privateKey, publicKey, wait = sleep,
  monotonic = () => performance.now(), ...connection }) {
  validateTarget(target, neverStarted)
  target = Object.freeze({ ...target })
  const signingKey = createPrivateKey(privateKey)
  const verifyKey = createPublicKey(publicKey)
  const encoding = { format: 'der', type: 'spki' }
  if (!createPublicKey(signingKey).export(encoding).equals(verifyKey.export(encoding))) {
    throw Error('rehearsal key mismatch')
  }
  const request = saladApi({ ...connection, group: target.group })

  async function readTarget() {
    const record = await request('GET', '', 200)
    if (!exactGroup(record, target.group, target.groupId) || record.container?.image !== target.image) {
      throw Error('rehearsal group mismatch')
    }
    return record
  }

  async function requireStoppedEmpty() {
    const record = await readTarget()
    const inventory = await request('GET', '/instances', 200)
    if (!emptyStopped(record, inventory?.instances)) throw Error('rehearsal group is not stopped and empty')
  }

  let retired = false
  const sign = createRetirementSigner({
    privateKey: signingKey,
    verifyRetirement: () => retired,
    // The operator attests this rehearsal group never started and had no worker epoch to revoke.
    verifyRevocation: binding => neverStarted === true && binding.workerGeneration === null,
  })
  const verify = createRetirementVerifier({ publicKey: verifyKey })

  progress.stage = 'initial read'
  try {
    await readTarget()
  } catch (error) {
    if (error.status === 404) throw new MissingGroupBeforeStop()
    throw error
  }
  progress.stage = 'stop request'
  await request('POST', '/stop', 202)
  progress.stage = 'first stopped-empty read'
  await requireStoppedEmpty()
  const firstObservedAt = monotonic()
  const secondReadAt = firstObservedAt + observationInterval
  let remaining = observationInterval
  while (remaining > 0) {
    await wait(Math.ceil(remaining))
    remaining = secondReadAt - monotonic()
  }
  progress.stage = 'second stopped-empty read'
  await requireStoppedEmpty()

  progress.stage = 'delete request'
  await request('DELETE', '', 202)
  progress.stage = 'first absence read'
  await request('GET', '', 404)
  // Claude review: space the absence reads so the second is an independent observation.
  await wait(5_000)
  progress.stage = 'second absence read'
  await request('GET', '', 404)
  retired = true

  progress.stage = 'receipt'
  const evidence = await sign(target, null)
  if (!verify(target, null, evidence)) throw Error('rehearsal receipt verification')
  return { target, evidence }
}

async function runCli(args, { prompt = maskedPrompt, run = rehearse, output = console.log, readSecret = readDpapiSecret } = {}) {
  progress.stage = 'setup'
  try {
    const [group, groupId, leaseId, deadlineMs, privateKeyFile, publicKeyFile, receiptFile, attestation, flag, record] = args
    const dpapi = args.length === 10 && flag === '--watchdog-dpapi'
    if (!(args.length === 8 || dpapi) || !/^\d+$/.test(deadlineMs)) throw Error('usage')
    const target = { group, groupId, leaseId, deadline: Number(deadlineMs), image }
    const neverStarted = attestation === '--never-started'
    validateTarget(target, neverStarted)
    // Fail before stopping the group if a receipt already occupies the destination.
    const existing = await lstat(receiptFile).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) throw Error('receipt destination exists')
    const [privateKey, publicKey] = await Promise.all([readFile(privateKeyFile), readFile(publicKeyFile)])
    const key = dpapi ? readSecret(record, 'salad-pilot-watchdog-member.dpapi')
      : await prompt('Dedicated Salad watchdog key: ')
    const receipt = await run({ target, neverStarted, key, privateKey, publicKey })
    progress.stage = 'write receipt'
    await writeFile(receiptFile, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error instanceof MissingGroupBeforeStop) output('FAIL SALAD_GROUP_MISSING_OPERATOR_REVIEW')
    else {
      // Sanitized: fixed stage name and HTTP status only; never keys, URLs or provider bodies.
      const status = Number.isInteger(error?.status) ? ' http=' + error.status : ''
      output('FAIL SALAD_WATCHDOG_REHEARSAL stage=' + progress.stage.replace(/ /g, '-') + status)
    }
    return 1
  }
  output('PASS SALAD_WATCHDOG_REHEARSAL')
  return 0
}

if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code })

module.exports = { rehearse, runCli }
