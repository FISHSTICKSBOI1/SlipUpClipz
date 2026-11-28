'use strict'
const { createLocalAudioBroker } = require('./private-audio-local.cjs')
const { basename } = require('node:path')
const { isSyntheticPilotPolicy } = require('./synthetic-pilot-policy.cjs')
const { step6For, step6Kind } = require('./provider/step6-job.cjs')
const { step5Windows } = require('./provider/log-attestation.cjs')
const syntheticMedia = new WeakMap()

const allowedConsent = `c.account_id=$2 AND c.status='verified' AND c.scope='voice-cloning'
  AND length(c.evidence_id)>0 AND c.expires_at>clock_timestamp()`
const referenceRules = {
  put: `u.state='writing' AND u.expires_at>clock_timestamp()
    AND u.sha256=$4 AND c.reference_sha256=u.sha256 AND ${allowedConsent}`,
  read: `u.state='claimed' AND u.expires_at>clock_timestamp() AND c.reference_sha256=u.sha256
    AND ${allowedConsent} AND EXISTS(SELECT 1 FROM cloud_ai.jobs j JOIN cloud_ai.job_executions e USING(job_id)
      WHERE j.reference_id=u.reference_id AND j.account_id=u.account_id AND j.consent_id=u.consent_id
        AND j.reference_sha256=u.sha256 AND j.status='running' AND j.run_until>clock_timestamp()
        AND e.state='occupied' AND e.lease_until>clock_timestamp())`,
  erase: `(u.state IN ('retired','deleted') OR (u.state='claimed' AND EXISTS(
    SELECT 1 FROM cloud_ai.jobs j WHERE j.reference_id=u.reference_id AND j.account_id=u.account_id
      AND j.status NOT IN ('queued','running') AND j.provider_state<>'occupied' AND j.reference_pending)))`,
}
const outputRules = {
  put: `w.state='pending' AND j.status='running' AND j.run_until>clock_timestamp()
    AND e.state='released'
    AND e.completion_evidence->'attestation'->>'resultSha256'=$4
    AND c.reference_sha256=j.reference_sha256 AND ${allowedConsent}`,
  read: `w.state='closed' AND j.status='succeeded' AND j.output_expires_at>clock_timestamp()
    AND c.reference_sha256=j.reference_sha256 AND ${allowedConsent}`,
  erase: `j.status NOT IN ('queued','running') AND j.output_pending
    AND (j.status<>'succeeded' OR j.output_expires_at<=clock_timestamp())`,
}

// Supply only the restricted cloud_ai_broker connection. This process and
// the app share no worker-facing storage credentials or routes.
function createPilotMedia({ filename, key, query, syntheticPolicy, step6Provider }) {
  const step6 = step6For(step6Provider)
  if (step6Provider !== undefined && (!step6 || step6.syntheticPolicy !== syntheticPolicy)) throw Error('pilot_broker_configuration')
  if (typeof query !== 'function' || (syntheticPolicy !== undefined && (!isSyntheticPilotPolicy(syntheticPolicy) ||
      typeof filename !== 'string' || basename(filename) !== 'cloud-ai-synthetic-pilot.sqlite'))) throw Error('pilot_broker_configuration')
  const storage = createLocalAudioBroker({ filename, key,
    ...(step6 && { maxReferenceTtlMs: step5Windows.hardCeilingMs }), async authorize(operation, target, options) {
    if (!['put','read','erase'].includes(operation) || options.signal?.aborted) return false
    const reference = target.referenceId !== undefined
    const where = reference ? referenceRules[operation] : outputRules[operation]
    const receiptKind = step6 ? step6Kind : syntheticPolicy ? 'synthetic-pilot' : 'supervised-pilot'
    const receipt = operation === 'erase' ? '' : `AND e.completion_evidence->'attestation'->>'kind'='${receiptKind}'`
    const sql = reference
      ? `SELECT 1 FROM cloud_ai.reference_uploads u JOIN cloud_ai.consents c USING(consent_id)
          WHERE u.reference_id=$1 AND u.account_id=$2 AND u.write_id=$3 AND ${where}`
      : `SELECT 1 FROM cloud_ai.job_writes w JOIN cloud_ai.jobs j USING(job_id)
          JOIN cloud_ai.job_executions e USING(job_id) JOIN cloud_ai.consents c USING(consent_id)
          WHERE j.job_id=$1 AND j.account_id=$2 AND w.write_id=$3 AND ${where} ${receipt}`
    const args = [target.referenceId ?? target.jobId, target.owner, target.writeId]
    if (operation === 'put') args.push(options.sha256 ?? null)
    const { rowCount } = await query(sql, args)
    return rowCount === 1 && !options.signal?.aborted
  } })
  const broker = Object.freeze({ ...storage,
    async confirmReferenceErasure({ referenceId, writeId }) {
      if (!storage.hasErasureFence(referenceId, writeId)) return false
      const { rows } = await query('SELECT cloud_ai.confirm_reference_erasure($1,$2) AS erased', [referenceId, writeId])
      return rows[0]?.erased === true
    },
  })
  if (syntheticPolicy && !step6) syntheticMedia.set(broker, syntheticPolicy)
  return broker
}

module.exports = { createPilotMedia, isSyntheticPilotMedia: (broker, policy) =>
  syntheticMedia.has(broker) && (policy === undefined || syntheticMedia.get(broker) === policy) }
