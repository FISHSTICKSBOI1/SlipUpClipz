'use strict'

const { X509Certificate, createHash } = require('node:crypto')
const { error } = require('../provider/protocol.cjs')

// These methods belong only to the trusted provisioning and controller services.
// The CA and secret manager are separate dependencies; no private keys enter SQL.
function createWorkerGenerations({transaction, resolveSecret, now = Date.now}) {
  if (typeof transaction !== 'function' || typeof resolveSecret !== 'function') throw error('controller_configuration')
  const lock = db => db.query('SELECT pg_catalog.pg_advisory_xact_lock(724192, 5)')
  const change = (action, {signal, timeoutMs = 5_000} = {}) => transaction(async db => {
    signal?.throwIfAborted()
    await db.query("SELECT set_config('statement_timeout', $1, true)", [String(timeoutMs)])
    await lock(db)
    signal?.throwIfAborted()
    const result = await action(db)
    signal?.throwIfAborted()
    return result
  })
  // The standalone host schema also uses this store and has no pilot migrations.
  const hardened = async db => (await db.query(`SELECT to_regprocedure(
    'cloud_ai.worker_generation_enrollment_open(uuid)') IS NOT NULL AS enabled`)).rows[0].enabled
  const enrollmentOpen = async db => await hardened(db)
    ? 'AND cloud_ai.worker_generation_enrollment_open(g.generation_id)' : ''
  return Object.freeze({
    register({generationId,workerId,podId,bootId}, options) {
      return change(db => db.query(`INSERT INTO cloud_ai.worker_generations
        (generation_id,worker_id,pod_id,boot_id) VALUES ($1,$2,$3,$4)`,[generationId,workerId,podId,bootId]), options)
    },
    enroll({generationId,certificate,secretRef,expiresAt,replacesPin}, options) {
      const cert = new X509Certificate(certificate)
      const pin = createHash('sha256').update(cert.raw).digest('hex')
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || expiresAt > Date.parse(cert.validTo) ||
          expiresAt > now() + 86400000 || cert.ca || now() < Date.parse(cert.validFrom)) throw error('controller_configuration')
      return change(async db => {
        const active = await db.query(`SELECT 1 FROM cloud_ai.worker_generations
          WHERE generation_id=$1 AND invalidated_at IS NULL`,[generationId])
        if (!active.rowCount) throw error('controller_authentication')
        if (replacesPin) {
          const changed = await db.query(`UPDATE cloud_ai.worker_certificates SET revoked_at=clock_timestamp()
            WHERE generation_id=$1 AND pin=$2 AND revoked_at IS NULL`,[generationId,replacesPin])
          if (!changed.rowCount) throw error('controller_authentication')
        }
        if (await hardened(db)) {
          await db.query('SELECT cloud_ai.register_worker_certificate($1,$2,$3,$4)',
            [generationId,cert.raw,secretRef,new Date(expiresAt)])
        } else {
          await db.query(`INSERT INTO cloud_ai.worker_certificates (pin,generation_id,secret_ref,expires_at)
            VALUES ($1,$2,$3,$4)`,[pin,generationId,secretRef,new Date(expiresAt)])
        }
        return pin
      }, options)
    },
    invalidate(generationId) {
      // Credential invalidation does not alter an execution or release capacity.
      return change(db => db.query(`UPDATE cloud_ai.worker_generations SET invalidated_at=clock_timestamp()
        WHERE generation_id=$1 AND invalidated_at IS NULL`,[generationId]))
    },
    revoke(pin) {
      return change(db => db.query(`UPDATE cloud_ai.worker_certificates SET revoked_at=clock_timestamp()
        WHERE pin=$1 AND revoked_at IS NULL`,[pin]))
    },
    async authorizeLaunch({jobId,executionId,workerId,epoch,fingerprint,hostGeneration}) {
      return transaction(async db => (await db.query(`SELECT 1 FROM cloud_ai.controller_executions e
        JOIN cloud_ai.worker_generations g ON g.generation_id=e.host_generation AND g.worker_id=e.worker_id
        WHERE e.job_id=$1 AND e.execution_id=$2 AND e.worker_id=$3 AND e.epoch=$4
          AND e.fingerprint=$5 AND e.host_generation=$6 AND e.state='running'
          AND NOT e.cancel_requested AND g.invalidated_at IS NULL
          ${await enrollmentOpen(db)}
          AND EXISTS (SELECT 1 FROM cloud_ai.worker_certificates c WHERE c.generation_id=g.generation_id
            AND c.revoked_at IS NULL AND c.expires_at > clock_timestamp())`,
      [jobId,executionId,workerId,epoch,fingerprint,hostGeneration])).rowCount === 1)
    },
    async forInstance(instanceId, signal) {
      const { rows } = await transaction(async db => db.query(`SELECT generation_id,worker_id
        FROM cloud_ai.worker_generations g WHERE pod_id=$1 AND invalidated_at IS NULL
          ${await enrollmentOpen(db)}
          AND EXISTS (SELECT 1 FROM cloud_ai.worker_certificates c WHERE g.generation_id=c.generation_id
            AND c.revoked_at IS NULL AND c.expires_at > clock_timestamp())
        LIMIT 2`, [instanceId]))
      if (signal?.aborted || rows.length !== 1) return null
      return { id: rows[0].worker_id, hostGeneration: rows[0].generation_id }
    },
    async lookup(pin,{signal} = {}) {
      const row = await transaction(async db => (await db.query(`SELECT g.generation_id,g.worker_id,g.pod_id,
        c.secret_ref,c.expires_at FROM cloud_ai.worker_certificates c JOIN cloud_ai.worker_generations g USING(generation_id)
        WHERE c.pin=$1 AND c.revoked_at IS NULL AND g.invalidated_at IS NULL
          ${await enrollmentOpen(db)}
          AND c.expires_at > clock_timestamp()`,[pin])).rows[0])
      if (!row || signal?.aborted) return null
      const key = await resolveSecret(row.secret_ref,{signal})
      if (signal?.aborted) return null
      return {id:row.worker_id,hostGeneration:row.generation_id,podId:row.pod_id,credentialPin:pin,
        key,expiresAt:row.expires_at.getTime(),revoked:false}
    },
  })
}

module.exports = {createWorkerGenerations}
