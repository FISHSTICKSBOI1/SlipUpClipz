'use strict'

const { fail, verifiedConsent } = require('../domain.cjs')
const { checkWindow } = require('./rate-limits.cjs')

function upload(row) {
  if (!row) return null
  return { owner: row.account_id, referenceId: row.reference_id, consentId: row.consent_id,
    sha256: row.sha256, writeId: row.write_id, expiresAt: row.expires_at.getTime(), state: row.state }
}

function postgresReferences(tx, one, date, confirmReferenceErasure, productionContract, limits) {
  const deleting = owner => productionContract ? `EXISTS(SELECT 1 FROM cloud_ai.account_deletion_requests d
    WHERE d.account_id=${owner})` : 'false'
  return {
    issueReference: input => tx(async c => {
      const { owner, consentId, sha256, requestDigest, referenceId, writeId, at, expiresAt } = input
      await c.query(`SELECT account_id FROM cloud_ai.accounts WHERE account_id=$1
        FOR ${productionContract ? 'NO KEY UPDATE' : 'KEY SHARE'}`, [owner])
      if (productionContract && await one(c, `SELECT 1 WHERE ${deleting('$1')}`, [owner])) fail('cloud_access_denied', 403)
      if (productionContract) await c.query('SELECT cloud_ai.bind_speaker_attestation($1,$2,$3,$4)',
        [consentId,owner,sha256,requestDigest])
      await c.query('SELECT cloud_ai.lock_consent($1)', [consentId])
      const record = await one(c, `SELECT c.*,s.request_digest FROM cloud_ai.consents c
        ${productionContract?'LEFT JOIN':'JOIN'} cloud_ai.reference_consent_scopes s USING(consent_id) WHERE c.consent_id=$1`, [consentId])
      if (productionContract && record?.account_id === owner && record.status === 'revoked') fail('consent_revoked',403)
      if (!record || !verifiedConsent({ owner: record.account_id, referenceSha256: record.reference_sha256,
        status: record.status, scope: record.scope, evidenceId: record.evidence_id, expiresAt: record.expires_at.getTime() },
      owner, sha256, at) || record.request_digest !== requestDigest) fail('verified_permission_required', 403)
      if (productionContract) {
        const existing = upload(await one(c, 'SELECT * FROM cloud_ai.reference_uploads WHERE consent_id=$1', [consentId]))
        if (existing) {
          if (!['issued', 'writing', 'ready'].includes(existing.state) || existing.expiresAt <= at)
            fail('reference_not_available', 409)
          return existing
        }
        await checkWindow(c, { owner, at, limit: limits.maxReferencesPerMinute, reference: true })
      }
      const deadline = date(Math.min(expiresAt, record.expires_at.getTime()))
      await c.query(`INSERT INTO cloud_ai.reference_uploads
        (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$7) ON CONFLICT (consent_id) DO NOTHING`,
      [referenceId, owner, consentId, sha256, requestDigest, writeId, deadline])
      const r = upload(await one(c, 'SELECT * FROM cloud_ai.reference_uploads WHERE consent_id=$1', [consentId]))
      if (!r || !['issued', 'writing', 'ready'].includes(r.state) || r.expiresAt <= at) fail('reference_not_available', 409)
      if (productionContract) await c.query('INSERT INTO cloud_ai.reference_submissions VALUES($1,$2,$3)',
        [referenceId, owner, date(at)])
      return r
    }),
    startReference: ({ owner, referenceId, sha256, at }) => tx(async c => {
      const r = upload(await one(c, `SELECT * FROM cloud_ai.reference_uploads
        WHERE reference_id=$1 AND account_id=$2 FOR UPDATE`, [referenceId, owner]))
      if (!r) fail('invalid_reference')
      await c.query('SELECT cloud_ai.lock_consent($1)', [r.consentId])
      if (productionContract && await one(c, `SELECT 1 FROM cloud_ai.consents
        WHERE consent_id=$1 AND account_id=$2 AND status='revoked'`, [r.consentId,owner])) fail('consent_revoked',403)
      if (r.sha256 !== sha256 || r.expiresAt <= at) fail('invalid_reference')
      const consent = await one(c, `SELECT 1 FROM cloud_ai.consents WHERE consent_id=$1 AND status='verified'
        AND expires_at>clock_timestamp() AND $2::timestamptz>clock_timestamp()
        AND NOT ${deleting('cloud_ai.consents.account_id')}`, [r.consentId, date(r.expiresAt)])
      if (!consent) fail('verified_permission_required', 403)
      if (!['issued', 'writing', 'ready'].includes(r.state)) fail('reference_not_available', 409)
      if (r.state === 'issued') {
        await c.query("UPDATE cloud_ai.reference_uploads SET state='writing' WHERE reference_id=$1", [referenceId])
        r.state = 'writing'
      }
      return r
    }),
    finishReference: ({ owner, referenceId, writeId, bytes, durationMs }) => tx(async c => {
      if (productionContract) {
        await c.query('SELECT account_id FROM cloud_ai.accounts WHERE account_id=$1 FOR NO KEY UPDATE', [owner])
        if (await one(c, `SELECT 1 WHERE ${deleting('$1')}`, [owner])) fail('cloud_access_denied', 403)
      }
      const r = await one(c, 'SELECT cloud_ai.finish_reference_upload($1,$2,$3,$4,$5) AS ok',
        [referenceId, owner, writeId, bytes, durationMs])
      if (r?.ok === true) return
      const ready = await one(c, `SELECT 1 FROM cloud_ai.reference_uploads u
        JOIN cloud_ai.media_references m USING(reference_id) JOIN cloud_ai.consents c USING(consent_id)
        WHERE u.reference_id=$1 AND u.account_id=$2 AND u.write_id=$3 AND u.state='ready'
        AND m.account_id=u.account_id AND m.sha256=u.sha256 AND m.immutable_version='private:'||u.write_id::text
        AND m.byte_length=$4 AND m.duration_ms=$5 AND u.expires_at>clock_timestamp()
        AND c.status='verified' AND c.expires_at>clock_timestamp()`,
      [referenceId, owner, writeId, bytes, durationMs])
      if (!ready) fail('reference_not_available', 409)
    }),
    retireReference: ({ owner, referenceId, at }) => tx(c => c.query(`UPDATE cloud_ai.reference_uploads
      SET state='retired',cleanup_at=$3 WHERE reference_id=$1 AND account_id=$2
      AND state IN ('issued','writing','ready')`, [referenceId, owner, date(at)])),
    dueReferences: ({ at }) => tx(async c => (await c.query(`WITH due AS (
        SELECT u.reference_id FROM cloud_ai.reference_uploads u JOIN cloud_ai.consents c USING(consent_id)
        WHERE (u.state='retired' AND u.cleanup_at<=$1) OR
          (u.state IN ('issued','writing','ready') AND (u.expires_at<=$1 OR c.status='revoked' OR c.expires_at<=$1 OR ${deleting('u.account_id')}))
        ORDER BY u.cleanup_at,u.reference_id LIMIT 20 FOR UPDATE OF u SKIP LOCKED
      ) UPDATE cloud_ai.reference_uploads u SET state='retired',cleanup_at=$2
        FROM due WHERE u.reference_id=due.reference_id RETURNING u.*`, [date(at), date(at + 60_000)])).rows.map(upload)),
    acknowledgeReference: async ({ referenceId, writeId }) => {
      if (await confirmReferenceErasure?.({ referenceId, writeId }) !== true) fail('reference_cleanup_unconfirmed', 503)
    },
    inspectStagedReference: ({ owner, referenceId }) => tx(async c => {
      const r = await one(c, `SELECT u.*,m.byte_length,m.duration_ms FROM cloud_ai.reference_uploads u
        JOIN cloud_ai.media_references m USING(reference_id) WHERE u.reference_id=$1 AND u.account_id=$2
        AND u.state IN ('ready','claimed') AND u.expires_at>clock_timestamp()`, [referenceId, owner])
      return r && { ...upload(r), immutable: true, version: `private:${r.write_id}`, bytes: r.byte_length, durationMs: r.duration_ms }
    }),
    referenceForExecution: ({ owner, jobId, referenceId, sha256, executionId }) => tx(async c => upload(await one(c,
      `SELECT u.* FROM cloud_ai.reference_uploads u JOIN cloud_ai.jobs j USING(reference_id)
      JOIN cloud_ai.consents c ON c.consent_id=j.consent_id JOIN cloud_ai.job_executions e USING(job_id)
      WHERE u.reference_id=$1 AND u.account_id=$2 AND u.sha256=$3 AND j.job_id=$4 AND e.execution_id=$5
      AND j.account_id=u.account_id AND j.consent_id=u.consent_id AND j.reference_sha256=u.sha256
      AND u.state='claimed' AND j.status='running' AND e.state='occupied' AND e.dispatch_started_at IS NOT NULL
      AND j.run_until>clock_timestamp() AND e.lease_until>clock_timestamp()
      AND u.expires_at>clock_timestamp() AND c.expires_at>clock_timestamp() AND c.status='verified'
      AND NOT ${deleting('u.account_id')}`,
    [referenceId, owner, sha256, jobId, executionId]))),
  }
}

module.exports = { postgresReferences }
