'use strict'

const { randomBytes } = require('node:crypto')
const { uuid } = require('../provider/salad-shared.cjs')

const sha = /^[a-f0-9]{64}$/
const machine = /^[A-Za-z0-9_-]{1,80}$/
const deny = () => Error('log_attestation_denied')

function runIds(binding) {
  if (binding?.organization !== 'slipupclipz' || binding.project !== 'default' ||
      ![binding.leaseId,binding.groupId,binding.generationId].every(id => typeof id === 'string' && uuid.test(id)) ||
      !Number.isSafeInteger(binding.deadline) || binding.deadline <= 0) throw deny()
  return [binding.leaseId,binding.groupId,binding.generationId,binding.deadline]
}

function attestationIds(binding, keySha256) {
  const [lease, group, generation, deadline] = runIds(binding)
  if (!uuid.test(binding.instanceId ?? '') || typeof keySha256 !== 'string' || !sha.test(keySha256)) throw deny()
  return [lease,group,binding.instanceId,generation,deadline,keySha256]
}

function queryOne(transaction) {
  if (typeof transaction !== 'function') throw deny()
  return (sql, params) => transaction(async db => (await db.query(sql, params)).rows[0] ?? null)
}

function createPilotLogAttestationController(transaction) {
  const query = queryOne(transaction)
  return Object.freeze({
    async reserve(binding, startupDeadline) {
      if (!Number.isSafeInteger(startupDeadline) || startupDeadline <= 0 || startupDeadline > binding?.deadline) throw deny()
      const row = await query('SELECT cloud_ai.reserve_pilot_log_enrollment($1,$2,$3,$4,$5) AS ok',
        [...runIds(binding),startupDeadline])
      return row?.ok === true
    },
    async approve({ binding, keySha256 }, { signal } = {}) {
      const ids = attestationIds(binding, keySha256)
      if (!machine.test(binding.machineId ?? '')) throw deny()
      const nonce = randomBytes(32).toString('hex')
      return transaction(async db => {
        signal?.throwIfAborted()
        const { rows: [row] } = await db.query('SELECT cloud_ai.approve_pilot_log_enrollment($1,$2,$3,$4,$5,$6,$7,$8) AS ok',
          [...ids.slice(0, 5),binding.machineId,keySha256,nonce])
        signal?.throwIfAborted()
        return row?.ok === true
      })
    },
    async close(binding, compromised) {
      if (typeof compromised !== 'boolean') throw deny()
      return transaction(async db => {
        const { rows: [result] } = await db.query(
          'SELECT cloud_ai.close_pilot_log_enrollment($1,$2,$3,$4,$5) AS ok', [...runIds(binding),compromised])
        if (result?.ok !== true) return null
        const { rows: [receipt] } = await db.query(`SELECT state #>> '{saladPilot,worker,hostGeneration}' AS generation
          FROM cloud_ai.shared_gpu WHERE singleton AND state #>> '{saladPilot,binding,leaseId}' = $1`, [binding.leaseId])
        return { workerGeneration: receipt?.generation ?? null }
      })
    },
    async enrollmentState(binding) {
      const row = await query(`SELECT a.status, a.expires_at, g.invalidated_at,
        EXISTS (SELECT 1 FROM cloud_ai.worker_certificates c WHERE c.generation_id = a.generation_id
          AND c.revoked_at IS NULL AND c.expires_at > clock_timestamp()) AS issued
        FROM cloud_ai.pilot_enrollment_attestations a
        JOIN cloud_ai.worker_generations g USING (generation_id)
        WHERE a.lease_id = $1 AND a.group_id = $2 AND a.generation_id = $3 AND a.deadline = $4`, runIds(binding))
      if (!row || row.invalidated_at !== null) return null
      return { status: row.status, expiresAt: row.expires_at.getTime(), issued: row.issued }
    },
  })
}

function createPilotLogAttestationReader(transaction) {
  const query = queryOne(transaction)
  async function readAttestation({ binding, keySha256 }, { signal } = {}) {
    if (signal?.aborted) return null
    const row = await query('SELECT * FROM cloud_ai.read_pilot_log_enrollment($1,$2,$3,$4,$5,$6)',
      attestationIds(binding, keySha256))
    if (!row || signal?.aborted) return null
    return { attestationId: row.attestation_id,
      binding: { organization: 'slipupclipz', project: 'default', leaseId: row.lease_id, groupId: row.group_id,
      instanceId: row.instance_id, machineId: row.machine_id, generationId: row.generation_id, deadline: Number(row.deadline) },
    keySha256: row.key_sha256, issuedAt: row.approved_by_operator_at.getTime(), expiresAt: row.expires_at.getTime() }
  }
  return Object.freeze({
    readAttestation,
    async releaseChallenge(input, { signal } = {}) {
      if (signal?.aborted) return null
      const row = await query('SELECT * FROM cloud_ai.read_pilot_log_enrollment($1,$2,$3,$4,$5,$6)',
        attestationIds(input.binding, input.keySha256))
      return row && !signal?.aborted ? { evidence: row.attestation_id, nonce: row.nonce } : null
    },
  })
}

module.exports = { createPilotLogAttestationController, createPilotLogAttestationReader }
