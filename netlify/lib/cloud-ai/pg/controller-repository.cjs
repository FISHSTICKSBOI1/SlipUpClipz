'use strict'
const { transition }=require('../provider/controller.cjs')
const { error }=require('../provider/protocol.cjs')
// Inject a dedicated controller transaction runner, never client/browser credentials.
// No default connection and no automatic schema creation or migration.
function createControllerRepository({ transaction, workerGenerations = false, syntheticOnly = false }) {
  const capacity=1 // Fixed globally for the pilot; no per-process capacity override.
  if(typeof transaction!=='function'||typeof syntheticOnly!=='boolean'||(syntheticOnly&&!workerGenerations))throw error('controller_configuration')
  return Object.freeze({async apply(r){
    try{const outcome=await transaction(async c=>{
      // Global serialization includes admission and replay. Never expire occupancy.
      await c.query('SELECT pg_catalog.pg_advisory_xact_lock(724192, 5)')
      const at=Number((await c.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS at')).rows[0].at)
      if(r.expiresAt<=at)throw error('controller_expired_request')
      r={...r,at}
      if (r.hostGeneration && !workerGenerations) throw error('controller_authentication')
      if (workerGenerations && (r.workerPrincipal || ['claim','start','finish'].includes(r.operation))) {
        const active=await c.query(`SELECT 1 FROM cloud_ai.worker_generations g
          JOIN cloud_ai.worker_certificates p USING (generation_id)
          WHERE g.generation_id=$1 AND g.worker_id=$2 AND p.pin=$3
            AND g.invalidated_at IS NULL AND p.revoked_at IS NULL
            AND p.expires_at >= to_timestamp($4::double precision / 1000)`,
        [r.hostGeneration,r.workerPrincipal,r.credentialPin,r.expiresAt])
        if (!active.rowCount) throw error('controller_authentication')
      }
      // Preserve retained test/audit history; count only live replay windows.
      // Any future archival/deletion policy requires its own authorization.
      if(Number((await c.query('SELECT count(*) AS n FROM cloud_ai.controller_requests WHERE expires_at > $1',[r.at])).rows[0].n)>=10000)throw error('controller_replay_capacity')
      await c.query('INSERT INTO cloud_ai.controller_requests VALUES($1,$2)',[r.requestId,r.expiresAt])
      const raw=(await c.query('SELECT * FROM cloud_ai.controller_executions WHERE execution_id=$1 FOR UPDATE',[r.executionId])).rows[0]
      // Strict installations without the optional pilot migration retain their
      // original behavior. Synthetic installations must persist their scope.
      const receiptKind=syntheticOnly?'synthetic-pilot':'supervised-pilot'
      if(raw&&(raw.pilot_receipt_kind??'supervised-pilot')!==receiptKind)throw error('controller_receipt_scope')
      const row=raw&&{jobId:raw.job_id,executionId:raw.execution_id,state:raw.state,epoch:raw.epoch,owner:raw.worker_id,until:Number(raw.authorization_until),cancel:raw.cancel_requested,receiptId:raw.receipt_id,resultHash:raw.result_hash,fingerprint:raw.fingerprint,cleanupPending:raw.cleanup_pending,
        ...(raw.host_generation&&{hostGeneration:raw.host_generation})}
      const occupied=Number((await c.query("SELECT count(*) AS n FROM cloud_ai.controller_executions WHERE state IN ('authorized','running')")).rows[0].n)
      let result
      try { result=transition(row,r,occupied,capacity) }
      catch(e){return {rejected:/^controller_[a-z_]+$/.test(e?.code)?e.code:'controller_invalid_request'}}
      const n=result.row
      if(n){
        const values=[n.executionId,n.jobId,n.state,n.epoch,n.owner,n.until,n.cancel,n.receiptId,n.resultHash,n.fingerprint,n.cleanupPending]
        if(workerGenerations)values.push(n.hostGeneration??null)
        if(syntheticOnly)values.push(receiptKind)
        await c.query(`INSERT INTO cloud_ai.controller_executions
          (execution_id,job_id,state,epoch,worker_id,authorization_until,cancel_requested,receipt_id,result_hash,fingerprint,cleanup_pending${workerGenerations?',host_generation':''}${syntheticOnly?',pilot_receipt_kind':''})
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11${workerGenerations?',$12':''}${syntheticOnly?',$13':''})
          ON CONFLICT(execution_id) DO UPDATE SET state=$3,epoch=$4,worker_id=$5,authorization_until=$6,cancel_requested=$7,receipt_id=$8,result_hash=$9,cleanup_pending=$11${workerGenerations?',host_generation=$12':''}`,values)
      }
      return {reply:result.reply}
    });if(outcome.rejected)throw error(outcome.rejected);return outcome.reply
    }catch(e){if(/^controller_[a-z_]+$/.test(e?.code))throw e;throw error('controller_registry_unavailable')}
  }})
}
module.exports={createControllerRepository}
