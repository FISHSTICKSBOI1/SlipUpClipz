'use strict'

const { fail } = require('../domain.cjs')
const { emitEvent, maintainOutbox } = require('./events.cjs')
const { WINDOW_MS } = require('./rate-limits.cjs')
const DELETION_ALERT_MS = 24 * 60 * 60 * 1000

const deleting = account => `EXISTS(SELECT 1 FROM cloud_ai.account_deletion_requests d WHERE d.account_id=${account})`
const terminal = "j.finished_at IS NOT NULL AND j.scrubbed_at IS NULL"

// The source upload/job is locked before fencing, as it is during a broker write.
async function fence(c, key, owner, writeId) {
  const changed = await c.query(`INSERT INTO cloud_ai.private_media_objects AS m(object_key,account_id,write_id,fence_id)
    VALUES($1,$2,$3,gen_random_uuid()) ON CONFLICT(object_key) DO UPDATE
    SET fence_id=COALESCE(m.fence_id,EXCLUDED.fence_id),ciphertext=NULL,sha256=NULL,expires_at=NULL
    WHERE m.account_id=$2 AND m.write_id=$3`, [key, owner, writeId])
  if (changed.rowCount !== 1) fail('storage_unavailable', 503)
}

function maintenanceOperations({ tx, one, date, settle, permitted, lockJob, releaseUndispatched, consentSQL }) {
  return {
    async maintain({ at, signal, limit, metadataRetentionMs }) {
      if (!Number.isSafeInteger(at) || !Number.isFinite(+new Date(at)) ||
          !Number.isInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(metadataRetentionMs) || metadataRetentionMs < 1 ||
          !Number.isFinite(+new Date(at - metadataRetentionMs))) fail('invalid_request')
      const now = date(at)
      const summary = { jobsSettled: 0, undispatchedExecutionsReleased: 0, referencesErased: 0, outputsErased: 0,
        textsErased: 0, jobsScrubbed: 0, deletionsCompleted: 0, submissionsPruned: 0 }
      if (!signal?.aborted) {
        const candidates = await tx(async c => (await c.query(`SELECT j.job_id,j.account_id FROM cloud_ai.jobs j
          WHERE (j.finished_at IS NULL AND (LEAST(j.expires_at,j.run_until)<=$2 OR NOT ${consentSQL}))
            OR (j.finished_at IS NOT NULL AND j.provider_state='occupied' AND EXISTS(
              SELECT FROM cloud_ai.job_executions e WHERE e.job_id=j.job_id AND e.dispatch_started_at IS NULL))
          ORDER BY j.expires_at,j.job_id LIMIT $1`, [limit, now, true])).rows)
        for (const candidate of candidates) {
          if (signal?.aborted) break
          const result = await tx(async c => {
            if (!await one(c, 'SELECT account_id FROM cloud_ai.accounts WHERE account_id=$1 FOR NO KEY UPDATE SKIP LOCKED',
              [candidate.account_id])) return
            const j = await lockJob(c, candidate.job_id)
            if (j.finished_at) {
              if (await releaseUndispatched(c, j.job_id, at)) return 'undispatchedExecutionsReleased'
              return
            }
            if (Math.min(+j.expires_at, j.run_until ? +j.run_until : Infinity) > at && await permitted(c, j, at)) return
            await settle(c, j, { status: 'failed', at, error: 'expired_or_permission_revoked' })
            return 'jobsSettled'
          })
          if (result) summary[result]++
        }
      }
      if (!signal?.aborted) summary.referencesErased += await tx(async c => {
        const { rows } = await c.query(`SELECT u.* FROM cloud_ai.reference_uploads u
          JOIN cloud_ai.consents a USING(consent_id)
          WHERE (u.state='retired' AND (u.cleanup_at<=$1 OR ${deleting('u.account_id')}))
          OR (u.state IN ('issued','writing','ready') AND
            (u.expires_at<=$1 OR a.expires_at<=$1 OR a.status='revoked' OR ${deleting('u.account_id')}))
          ORDER BY u.cleanup_at,u.reference_id LIMIT $2 FOR UPDATE OF u SKIP LOCKED`, [now, limit])
        for (const u of rows) {
          if (u.state !== 'retired') await c.query("UPDATE cloud_ai.reference_uploads SET state='retired' WHERE reference_id=$1",
            [u.reference_id])
          await fence(c, `tmp/references/${u.reference_id}`, u.account_id, u.write_id)
          if (!(await one(c, 'SELECT cloud_ai.confirm_db_reference_erasure($1,$2) AS ok',
            [u.reference_id, u.write_id])).ok) fail('storage_unavailable', 503)
          await c.query('DELETE FROM cloud_ai.media_references WHERE reference_id=$1 AND claimed_job_id IS NULL',
            [u.reference_id])
        }
        return rows.length
      })

      if (!signal?.aborted) {
        const counts = await tx(async c => {
          const result = { referencesErased: 0, outputsErased: 0, textsErased: 0 }
          const { rows } = await c.query(`SELECT j.*
            FROM cloud_ai.jobs j WHERE ${terminal} AND (
              (j.reference_pending AND j.provider_state<>'occupied')
              OR (j.status<>'succeeded' AND (j.output_pending OR j.write_state='pending'))
              OR (j.status='succeeded' AND (
                (j.output_expires_at>$2 AND NOT ${consentSQL})
                OR (j.output_expires_at<=$2 AND (j.output_pending OR EXISTS(
                  SELECT FROM cloud_ai.job_writes w JOIN cloud_ai.private_media_objects m USING(write_id)
                  WHERE w.job_id=j.job_id AND m.ciphertext IS NOT NULL)))))
              OR EXISTS(SELECT FROM cloud_ai.job_secrets s WHERE s.job_id=j.job_id))
            ORDER BY j.finished_at,j.job_id LIMIT $1 FOR UPDATE OF j SKIP LOCKED`, [limit, now, true])
          for (const j of rows) {
            if (j.reference_pending && j.provider_state !== 'occupied') {
              const u = await one(c, 'SELECT * FROM cloud_ai.reference_uploads WHERE reference_id=$1 FOR UPDATE',
                [j.reference_id])
              if (u && u.state !== 'deleted') {
                await fence(c, `tmp/references/${u.reference_id}`, u.account_id, u.write_id)
                if (!(await one(c, 'SELECT cloud_ai.confirm_db_reference_erasure($1,$2) AS ok',
                  [u.reference_id, u.write_id])).ok) fail('storage_unavailable', 503)
                result.referencesErased++
              }
              await c.query('UPDATE cloud_ai.jobs SET reference_pending=false WHERE job_id=$1', [j.job_id])
            }
            const outputDue = j.status === 'succeeded'
              ? +j.output_expires_at <= at || !await permitted(c, j, at)
              : j.output_pending || j.write_state === 'pending'
            if (outputDue) {
              const w = await one(c, 'SELECT * FROM cloud_ai.job_writes WHERE job_id=$1 FOR UPDATE', [j.job_id])
              if (w) {
                await fence(c, w.object_key, j.account_id, w.write_id)
                await c.query("UPDATE cloud_ai.job_writes SET state='closed' WHERE job_id=$1 AND state='pending'", [j.job_id])
                result.outputsErased++
              }
              await c.query(`UPDATE cloud_ai.jobs SET output_pending=false,
                output_expires_at=CASE WHEN output_expires_at IS NOT NULL THEN LEAST(output_expires_at,$2) END,
                write_state=CASE WHEN write_state='pending' THEN 'closed' ELSE write_state END WHERE job_id=$1`,
              [j.job_id, now])
            }
            result.textsErased += (await c.query('DELETE FROM cloud_ai.job_secrets WHERE job_id=$1', [j.job_id])).rowCount
          }
          return result
        })
        for (const [key, value] of Object.entries(counts)) summary[key] += value
      }

      // Expiry and account deletion also fence orphaned payloads and references
      // whose provider occupancy has yet to reconcile.
      if (!signal?.aborted) {
        await tx(c => c.query(`WITH due AS (
          SELECT object_key FROM cloud_ai.private_media_objects m WHERE ciphertext IS NOT NULL
            AND (m.expires_at<=$1 OR ${deleting('m.account_id')})
          ORDER BY expires_at,object_key LIMIT $2 FOR UPDATE SKIP LOCKED
        ) UPDATE cloud_ai.private_media_objects m SET ciphertext=NULL,sha256=NULL,expires_at=NULL,
          fence_id=COALESCE(m.fence_id,gen_random_uuid()) FROM due WHERE m.object_key=due.object_key`, [now, limit]))
      }

      if (!signal?.aborted) summary.jobsScrubbed = await tx(async c => {
        const { rows } = await c.query(`SELECT j.job_id,j.reference_id FROM cloud_ai.jobs j
          WHERE ${terminal} AND NOT j.reference_pending AND NOT j.output_pending
            AND j.provider_state<>'occupied' AND j.write_state<>'pending'
            AND (j.finished_at<=$1 OR ${deleting('j.account_id')})
            AND (j.output_expires_at IS NULL OR j.output_expires_at<=$2)
            AND NOT EXISTS(SELECT FROM cloud_ai.job_secrets s WHERE s.job_id=j.job_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.job_writes w JOIN cloud_ai.private_media_objects m USING(write_id)
              WHERE w.job_id=j.job_id AND m.ciphertext IS NOT NULL)
          ORDER BY j.finished_at,j.job_id LIMIT $3 FOR UPDATE OF j SKIP LOCKED`, [date(at - metadataRetentionMs), now, limit])
        for (const j of rows) {
          for (const table of ['job_writes', 'job_executions', 'outbox', 'account_submissions'])
            await c.query(`DELETE FROM cloud_ai.${table} WHERE job_id=$1`, [j.job_id])
          await c.query('UPDATE cloud_ai.media_references SET claimed_job_id=NULL WHERE claimed_job_id=$1', [j.job_id])
          await c.query(`UPDATE cloud_ai.jobs SET scrubbed_at=$2,idempotency_key=NULL,fingerprint=NULL,
            reference_id=NULL,reference_sha256=NULL,consent_id=NULL,error=NULL,run_until=NULL,updated_at=NULL,
            created_at='epoch',expires_at='epoch'::timestamptz+interval '1 second',finished_at='epoch',
            output_expires_at=CASE WHEN status='succeeded' THEN 'epoch'::timestamptz END WHERE job_id=$1`, [j.job_id, now])
          await c.query('DELETE FROM cloud_ai.media_references WHERE reference_id=$1', [j.reference_id])
        }
        return rows.length
      })

      if (!signal?.aborted) await tx(async c => {
        await c.query(`WITH due AS (
          SELECT u.reference_id FROM cloud_ai.reference_uploads u JOIN cloud_ai.consents a USING(consent_id)
          WHERE u.state='deleted' AND (${deleting('u.account_id')} OR a.expires_at<=clock_timestamp())
            AND NOT EXISTS(SELECT FROM cloud_ai.jobs j WHERE j.reference_id=u.reference_id)
          ORDER BY u.reference_id LIMIT $1 FOR UPDATE OF u SKIP LOCKED
        ) DELETE FROM cloud_ai.reference_uploads u USING due WHERE u.reference_id=due.reference_id`, [limit])
        await c.query(`WITH due AS (
          SELECT m.reference_id FROM cloud_ai.media_references m WHERE m.claimed_job_id IS NULL
            AND (${deleting('m.account_id')} OR m.expires_at<=$2)
            AND NOT EXISTS(SELECT FROM cloud_ai.jobs j WHERE j.reference_id=m.reference_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.reference_uploads u WHERE u.reference_id=m.reference_id)
          ORDER BY m.reference_id LIMIT $1 FOR UPDATE SKIP LOCKED
        ) DELETE FROM cloud_ai.media_references m USING due WHERE m.reference_id=due.reference_id`, [limit, now])
        // Consent and its audit trail are retained. The scoped request digest is separate.
        await c.query(`WITH due AS (
          SELECT s.consent_id FROM cloud_ai.reference_consent_scopes s JOIN cloud_ai.consents a USING(consent_id)
            WHERE (${deleting('a.account_id')} OR a.expires_at<=clock_timestamp())
            AND NOT EXISTS(SELECT FROM cloud_ai.reference_uploads u WHERE u.consent_id=s.consent_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.jobs j WHERE j.consent_id=s.consent_id)
          ORDER BY s.consent_id LIMIT $1
        ) DELETE FROM cloud_ai.reference_consent_scopes s USING due WHERE s.consent_id=due.consent_id`, [limit])
      })

      if (!signal?.aborted) {
        for (const [table, id] of [['account_submissions', 'job_id'], ['reference_submissions', 'submission_id']]) {
          if (signal?.aborted) break
          summary.submissionsPruned += await tx(async c => (await c.query(`WITH due AS (
            SELECT ${id} FROM cloud_ai.${table} s WHERE submitted_at<=$1 OR ${deleting('s.account_id')}
            ORDER BY submitted_at,${id} LIMIT $2
          ) DELETE FROM cloud_ai.${table} s USING due WHERE s.${id}=due.${id}`, [date(at - WINDOW_MS), limit])).rowCount)
        }
      }
      if (!signal?.aborted) summary.deletionsCompleted = await tx(async c => {
        const { rows } = await c.query(`WITH due AS (
          SELECT d.request_id FROM cloud_ai.account_deletion_requests d WHERE d.completed_at IS NULL
            AND NOT EXISTS(SELECT FROM cloud_ai.jobs j WHERE j.account_id=d.account_id AND j.scrubbed_at IS NULL)
            AND NOT EXISTS(SELECT FROM cloud_ai.reference_uploads u WHERE u.account_id=d.account_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.media_references m WHERE m.account_id=d.account_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.private_media_objects m WHERE m.account_id=d.account_id AND ciphertext IS NOT NULL)
            AND NOT EXISTS(SELECT FROM cloud_ai.reference_consent_scopes s JOIN cloud_ai.consents a USING(consent_id)
              WHERE a.account_id=d.account_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.account_submissions s WHERE s.account_id=d.account_id)
            AND NOT EXISTS(SELECT FROM cloud_ai.reference_submissions s WHERE s.account_id=d.account_id)
          ORDER BY d.requested_at,d.request_id LIMIT $2 FOR UPDATE SKIP LOCKED
        ) UPDATE cloud_ai.account_deletion_requests d SET completed_at=$1 FROM due WHERE d.request_id=due.request_id
          RETURNING d.request_id,d.account_id`, [now, limit])
        for (const d of rows) await emitEvent(c, 'data.deleted', d.account_id, d.request_id, at)
        return rows.length
      })
      if (signal?.aborted) return { ...summary, outboxStuckByConsumer: {}, outboxAlerts: [],
        deletionsOverdue: 0, deletionAlertsRaised: 0, aborted: true }
      // Commit both sets of alert markers together so a failed alert query
      // cannot consume a marker without returning the corresponding alert.
      const alerts = await tx(async c => {
        const overdue = await one(c, `WITH due AS (
          SELECT request_id FROM cloud_ai.account_deletion_requests
          WHERE completed_at IS NULL AND requested_at<=$1 AND overdue_alerted_at IS NULL
          ORDER BY requested_at,request_id LIMIT $2 FOR UPDATE SKIP LOCKED
        ), marked AS (
          UPDATE cloud_ai.account_deletion_requests d SET overdue_alerted_at=$3
          FROM due WHERE d.request_id=due.request_id RETURNING 1
        ) SELECT (SELECT count(*)::int FROM marked) AS alerted,
          (SELECT count(*)::int FROM cloud_ai.account_deletion_requests
           WHERE completed_at IS NULL AND requested_at<=$1) AS total`, [date(at - DELETION_ALERT_MS), limit, now])
        return { ...await maintainOutbox(c, now, limit),
          deletionsOverdue: overdue.total, deletionAlertsRaised: overdue.alerted }
      })
      return { ...summary, ...alerts, aborted: signal?.aborted === true }
    },
  }
}

module.exports = { maintenanceOperations }
