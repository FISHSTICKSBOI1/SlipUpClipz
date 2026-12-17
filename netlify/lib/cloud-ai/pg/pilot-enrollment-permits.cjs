'use strict'

const { pilotSetting } = require('../pilot-config.cjs')
const { createHash, randomBytes } = require('node:crypto')
const { error } = require('../provider/protocol.cjs')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const sha = /^[0-9a-f]{64}$/
const deny = () => error('pilot_enrollment_denied')

function target(binding) {
  const ids = [binding?.leaseId, binding?.groupId, binding?.instanceId, binding?.generationId]
  if (binding?.organization !== pilotSetting('saladOrganization') || binding.project !== pilotSetting('saladProject') ||
      !ids.every(id => typeof id === 'string' && uuid.test(id)) ||
      !Number.isSafeInteger(binding.deadline) || binding.deadline <= 0) throw deny()
  return [...ids,binding.deadline]
}

// The caller must independently attest the key for this exact instance before
// authorization. Keep the controller's connection out of the enrollment service.
function createPilotPermitAuthorizer(transaction) {
  if (typeof transaction !== 'function') throw error('pilot_enrollment_configuration')
  return async ({ binding, keySha256 }) => {
    if (typeof keySha256 !== 'string' || !sha.test(keySha256)) throw deny()
    const ids = target(binding)
    const nonce = randomBytes(32).toString('hex')
    const nonceSha256 = createHash('sha256').update(nonce).digest('hex')
    try {
      const allowed = await transaction(async db => (await db.query(`SELECT
        cloud_ai.authorize_pilot_enrollment($1,$2,$3,$4,$5,$6,$7) AS allowed`, [...ids,keySha256,nonceSha256])).rows[0]?.allowed)
      if (allowed === true) return nonce
    } catch { /* An ambiguous commit requires reconciliation. */ }
    throw deny()
  }
}

function createPilotPermitConsumer(transaction) {
  if (typeof transaction !== 'function') throw error('pilot_enrollment_configuration')
  return async ({ binding, keySha256, nonceSha256, evidenceSha256, validUntil }, { signal } = {}) => {
    if (signal?.aborted || ![keySha256,nonceSha256,evidenceSha256].every(hash => typeof hash === 'string' && sha.test(hash)) ||
        !Number.isSafeInteger(validUntil) || validUntil <= 0 || validUntil > 8.64e15) return false
    try {
      const ids = target(binding)
      const allowed = await transaction(async db => (await db.query(`SELECT
        cloud_ai.consume_pilot_enrollment($1,$2,$3,$4,$5,$6,$7,$8,$9) AS allowed`,
      [...ids,keySha256,nonceSha256,evidenceSha256,new Date(validUntil)])).rows[0]?.allowed)
      return allowed === true && !signal?.aborted
    } catch { return false }
  }
}

module.exports = { createPilotPermitAuthorizer, createPilotPermitConsumer }
