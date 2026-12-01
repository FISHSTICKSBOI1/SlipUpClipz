'use strict'

const { pilotSetting, isPilotImage } = require('../pilot-config.cjs')
const { createPrivateKey, createPublicKey, sign, verify } = require('node:crypto')
const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const group = /^slipupclipz-cloud-desktop-[a-z0-9-]{1,34}$/
const counts = ['allocating_count', 'creating_count', 'running_count', 'stopping_count']
const armWindowMs = 15_000

function frame(target, evidence) {
  if (!id.test(target?.leaseId ?? '') || !id.test(target.groupId ?? '') || !group.test(target.group ?? '') ||
      !isPilotImage(target.image ?? '') || !Number.isSafeInteger(target.deadline) ||
      !Number.isSafeInteger(evidence?.observedAt) ||
      (evidence?.workerGeneration !== null && !id.test(evidence?.workerGeneration ?? ''))) {
    throw Error('invalid_watchdog_binding')
  }
  return Buffer.from(JSON.stringify(['slipup-salad-watchdog-retired-v1', pilotSetting('saladOrganization'), pilotSetting('saladProject'),
    target.group, target.groupId, target.leaseId, target.image, target.deadline,
    evidence.workerGeneration, evidence.observedAt]))
}

// Run only in the independent watchdog, after reconciliation through its own
// provider credentials and after the private worker inventory commits revocation.
function createRetirementSigner({ privateKey, verifyRetirement, verifyRevocation, now = Date.now }) {
  const key = privateKey?.type === 'private' ? privateKey : createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519' || typeof verifyRetirement !== 'function' ||
      typeof verifyRevocation !== 'function') throw Error('invalid_watchdog_configuration')
  return async (target, workerGeneration, signal) => {
    const binding = Object.freeze({ ...target, workerGeneration })
    if (signal?.aborted || await verifyRevocation(binding, signal) !== true ||
        await verifyRetirement(binding, signal) !== true || signal?.aborted) {
      throw Error('watchdog_retirement_unverified')
    }
    const evidence = { workerGeneration, observedAt: now() }
    return { ...evidence, signature: sign(null, frame(target, evidence), key).toString('base64url') }
  }
}

// The controller has only the public key and requires the durable expected
// worker generation. A POST acknowledgement or an unsigned empty list is insufficient.
function createRetirementVerifier({ publicKey, now = Date.now }) {
  const key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519') throw Error('invalid_watchdog_configuration')
  return (target, workerGeneration, evidence) => {
    try {
      if (evidence.workerGeneration !== workerGeneration || evidence.observedAt > now() ||
          !/^[A-Za-z0-9_-]{86}$/.test(evidence.signature)) return false
      return verify(null, frame(target, evidence), key, Buffer.from(evidence.signature, 'base64url'))
    } catch { return false }
  }
}

// Invoke from the watchdog after its independent Stop and empty-inventory
// confirmation. The deployment must reserve the name permanently.
function createSaladRetirementCheck({ target, key, send = fetch }) {
  const { group: name, groupId } = target ?? {}
  if (!group.test(name ?? '') || !id.test(groupId ?? '') ||
      typeof key !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(key)) throw Error('invalid_watchdog_configuration')
  return async (binding, signal) => {
    if (binding?.group !== name || binding.groupId !== groupId ||
        process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || signal?.aborted) return false
    const prefix = `https://api.salad.com/api/public/organizations/${pilotSetting('saladOrganization')}/projects/${pilotSetting('saladProject')}/containers`
    const path = prefix + '/' + binding.group
    async function request(url, method = 'GET') {
      const timeout = AbortSignal.timeout(4000)
      return send(url, { method, redirect: 'error', cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { 'Salad-Api-Key': key } })
    }
    try {
      const definition = await request(path)
      if (definition.status !== 200) return false
      const record = await definition.json()
      const state = record?.current_state
      if (record.id !== binding.groupId || record.name !== binding.group || record.organization_name !== pilotSetting('saladOrganization') ||
          record.project_name !== pilotSetting('saladProject') || state?.status !== 'stopped' ||
          !counts.every(name => state.instance_status_counts?.[name] === 0)) return false
      const inventory = await request(path + '/instances')
      if (inventory.status !== 200) return false
      const { instances } = await inventory.json()
      if (!Array.isArray(instances) || instances.length !== 0) return false
      const deletion = await request(path, 'DELETE')
      await deletion.body?.cancel()
      if (deletion.status !== 202) return false
      const absent = await request(path)
      await absent.body?.cancel()
      if (absent.status !== 404) return false
      const independent = await request(prefix)
      if (independent.status !== 200) return false
      const { items } = await independent.json()
      return !signal?.aborted && Array.isArray(items) &&
        items.every(item => item.id !== binding.groupId && item.name !== binding.group)
    } catch {
      return false
    }
  }
}

function armFrame(target, checkedAt) {
  if (!Number.isSafeInteger(target.hourlyMicros) || target.hourlyMicros < 1 || target.hourlyMicros > 200_000 ||
      !Number.isSafeInteger(checkedAt) || target.deadline <= checkedAt || target.deadline - checkedAt > 1_800_000) {
    throw Error('invalid_watchdog_arm')
  }
  return Buffer.concat([Buffer.from('arm-v1:' + target.hourlyMicros + ':'),
    frame(target, { workerGeneration: null, observedAt: checkedAt })])
}

function createArmSigner({ privateKey, supervisionReady, now = Date.now }) {
  const key = privateKey?.type === 'private' ? privateKey : createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519' || typeof supervisionReady !== 'function') throw Error('invalid_watchdog_configuration')
  return async (target, signal) => {
    if (signal?.aborted || await supervisionReady(target, signal) !== true || signal?.aborted) {
      throw Error('watchdog_not_armed')
    }
    const checkedAt = now()
    return { checkedAt, signature: sign(null, armFrame(target, checkedAt), key).toString('base64url') }
  }
}

function createArmVerifier({ publicKey, readArm, now = Date.now }) {
  const key = publicKey?.type === 'public' ? publicKey : createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' || typeof readArm !== 'function') throw Error('invalid_watchdog_configuration')
  return async (target, signal) => {
    try {
      const evidence = await readArm(target, signal)
      const age = now() - evidence.checkedAt
      return !signal?.aborted && age >= 0 && age < armWindowMs && target.deadline > now() &&
        /^[A-Za-z0-9_-]{86}$/.test(evidence.signature) &&
        verify(null, armFrame(target,evidence.checkedAt),key,Buffer.from(evidence.signature,'base64url'))
    } catch { return false }
  }
}

module.exports = { createRetirementSigner, createRetirementVerifier, createSaladRetirementCheck, createArmSigner, createArmVerifier }
