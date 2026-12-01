'use strict'

const { pilotSetting } = require('../pilot-config.cjs')
const { randomBytes } = require('node:crypto')
const { uuid } = require('../provider/salad-shared.cjs')

const { step5Windows } = require('../provider/log-attestation.cjs')

const sha = /^[a-f0-9]{64}$/
const machine = /^[A-Za-z0-9_-]{1,80}$/
const deny = () => Error('log_attestation_denied')

function runIds(binding) {
  if (binding?.organization !== pilotSetting('saladOrganization') || binding.project !== pilotSetting('saladProject') ||
      ![binding.leaseId,binding.groupId,binding.generationId].every(id => typeof id === 'string' && uuid.test(id)) ||
      !Number.isSafeInteger(binding.deadline) || binding.deadline <= 0) throw deny()
  return [binding.leaseId,binding.groupId,binding.generationId,binding.deadline]
}

function attestationIds(binding, keySha256) {
  const [lease, group, generation, deadline] = runIds(binding)
  if (!uuid.test(binding.instanceId ?? '') || typeof keySha256 !== 'string' || !sha.test(keySha256)) throw deny()
  return [lease,group,binding.instanceId,generation,deadline,keySha256]
}

function boundedTransaction(transaction) {
  if (typeof transaction !== 'function') throw deny()
  return (action, { signal, timeoutMs = 5_000 } = {}) => transaction(async db => {
    signal?.throwIfAborted()
    await db.query("SELECT set_config('statement_timeout', $1, true)", [String(timeoutMs)])
    signal?.throwIfAborted()
    const result = await action(db)
    signal?.throwIfAborted()
    return result
  })
}

function createPilotLogAttestationController(transaction) {
  const transact = boundedTransaction(transaction)
  return Object.freeze({
    async reserve(binding, startupDeadline, options) {
      if (!Number.isSafeInteger(startupDeadline) || startupDeadline <= 0 || startupDeadline > binding?.deadline) throw deny()
      const { rows: [row] } = await transact(db => db.query(
        'SELECT cloud_ai.reserve_pilot_log_enrollment($1,$2,$3,$4,$5) AS ok', [...runIds(binding),startupDeadline]), options)
      return row?.ok === true
    },
    async reserveRunningAnchor(binding, options) {
      const { rows: [row] } = await transact(db => db.query(
        'SELECT cloud_ai.reserve_pilot_running_anchor($1,$2,$3,$4) AS ok', runIds(binding)), options)
      return row?.ok === true
    },
    async latchRunningAnchor(binding, { start, at, monotonicAt, instanceId, machineId }, options) {
      if (!uuid.test(instanceId ?? '') || !machine.test(machineId ?? '') ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(at) ||
          !Number.isFinite(monotonicAt) || monotonicAt < 0) throw deny()
      const { rows: [row] } = await transact(db => db.query(
        'SELECT * FROM cloud_ai.latch_pilot_running_anchor($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
        [...runIds(binding), start, at, monotonicAt, instanceId, machineId,
          step5Windows.attestationMs, step5Windows.runTailMs]), options)
      return row ? { attestationCutoff: Number(row.attestation_cutoff), runDeadline: Number(row.run_deadline) } : null
    },
    async approve({ binding, keySha256 }, options) {
      const ids = attestationIds(binding, keySha256)
      if (!machine.test(binding.machineId ?? '')) throw deny()
      const nonce = randomBytes(32).toString('hex')
      return transact(async db => {
        const { rows: [row] } = await db.query('SELECT cloud_ai.approve_pilot_log_enrollment($1,$2,$3,$4,$5,$6,$7,$8) AS ok',
          [...ids.slice(0, 5),binding.machineId,keySha256,nonce])
        return row?.ok === true
      }, options)
    },
    async close(binding, compromised, options) {
      if (typeof compromised !== 'boolean') throw deny()
      return transact(async db => {
        const { rows: [result] } = await db.query(
          'SELECT cloud_ai.close_pilot_log_enrollment($1,$2,$3,$4,$5) AS ok', [...runIds(binding),compromised])
        if (result?.ok !== true) return null
        const { rows: [receipt] } = await db.query(`SELECT state #>> '{saladPilot,worker,hostGeneration}' AS generation
          FROM cloud_ai.shared_gpu WHERE singleton AND state #>> '{saladPilot,binding,leaseId}' = $1`, [binding.leaseId])
        return { workerGeneration: receipt?.generation ?? null }
      }, options)
    },
    async enrollmentState(binding, options) {
      const { rows } = await transact(db => db.query(`SELECT a.status, a.expires_at, g.invalidated_at,
        c.pin IS NOT NULL AS certificate_exists, c.expires_at AS certificate_expires_at,
        c.revoked_at IS NOT NULL AS certificate_revoked,
        c.revoked_at IS NULL AND c.expires_at > clock_timestamp() AS issued
        FROM cloud_ai.pilot_enrollment_attestations a
        JOIN cloud_ai.worker_generations g USING (generation_id)
        LEFT JOIN cloud_ai.worker_certificates c USING (generation_id)
        WHERE a.lease_id = $1 AND a.group_id = $2 AND a.generation_id = $3 AND a.deadline = $4
          AND a.instance_id = $5 AND a.machine_id = $6`,
      [...runIds(binding), binding.instanceId, binding.machineId]), options)
      const [row] = rows
      if (rows.length !== 1 || row.invalidated_at !== null) return null
      return { status: row.status, expiresAt: row.expires_at.getTime(), issued: row.issued === true,
        certificateExists: row.certificate_exists, certificateExpiresAt: row.certificate_expires_at?.getTime() ?? null,
        certificateRevoked: row.certificate_revoked }
    },
  })
}

function createPilotLogAttestationReader(transaction) {
  const transact = boundedTransaction(transaction)
  const query = async (input, options) => {
    try {
      return await transact(async db => (await db.query(
        'SELECT * FROM cloud_ai.read_pilot_log_enrollment($1,$2,$3,$4,$5,$6)',
        attestationIds(input.binding, input.keySha256))).rows[0], options)
    } catch (error) {
      if (options.signal?.aborted) return null
      throw error
    }
  }
  async function readAttestation(input, options = {}) {
    const { signal } = options
    if (signal?.aborted) return null
    const row = await query(input, options)
    if (!row || signal?.aborted) return null
    return { attestationId: row.attestation_id,
      binding: { organization: pilotSetting('saladOrganization'), project: pilotSetting('saladProject'), leaseId: row.lease_id, groupId: row.group_id,
      instanceId: row.instance_id, machineId: row.machine_id, generationId: row.generation_id, deadline: Number(row.deadline) },
    keySha256: row.key_sha256, issuedAt: row.approved_by_operator_at.getTime(), expiresAt: row.expires_at.getTime() }
  }
  return Object.freeze({
    readAttestation,
    async releaseChallenge(input, options = {}) {
      const { signal } = options
      if (signal?.aborted) return null
      const row = await query(input, options)
      return row && !signal?.aborted ? { evidence: row.attestation_id, nonce: row.nonce } : null
    },
  })
}

module.exports = { createPilotLogAttestationController, createPilotLogAttestationReader }
