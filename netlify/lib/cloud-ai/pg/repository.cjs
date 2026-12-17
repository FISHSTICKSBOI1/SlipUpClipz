'use strict'
const { randomUUID } = require('node:crypto')
const { Pool } = require('pg')
const { loadRuntimeDatabaseConfig, loadProductionDatabaseConfig, runtimeConnectionConfig, transactionSettings } = require('../database-config.cjs')
const { ACTIVE, CloudError, fail, view, terminalAck, providerEvidence } = require('../domain.cjs')
const { step6For, step6Kind } = require('../provider/capabilities.cjs')
const { postgresReferences } = require('./references.cjs')
const { createPostgresAudioBroker } = require('./private-audio.cjs')
const { DEFAULT_LIMITS, WINDOW_MS, checkWindow, rateLimited } = require('./rate-limits.cjs')
const { emitEvent, deliveryOperations } = require('./events.cjs')
const { maintenanceOperations } = require('./maintenance.cjs')
const date = at => { if (!Number.isSafeInteger(at)) fail('invalid_request'); return new Date(at) }
const number = n => { const v=Number(n); if(!Number.isSafeInteger(v))fail('credit_limit');return v }
const ms = d => d == null ? undefined : new Date(d).getTime()
const uuid = id => typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
const verifiedConsentSQL = `EXISTS(SELECT 1 FROM cloud_ai.consents c WHERE c.consent_id=j.consent_id AND c.account_id=j.account_id
 AND c.reference_sha256=j.reference_sha256 AND c.status='verified' AND c.scope='voice-cloning' AND length(c.evidence_id)>0
 AND c.expires_at>$2 AND (NOT $3::boolean OR c.expires_at>clock_timestamp()))`
function job(r) {
  if(!r)return null
  return {id:r.job_id,owner:r.account_id,status:r.status,cost:number(r.cost),error:r.error||undefined,
    referenceId:r.reference_id,referenceSha256:r.reference_sha256,consentId:r.consent_id,
    createdAt:ms(r.created_at),updatedAt:ms(r.updated_at),finishedAt:ms(r.finished_at),
    expiresAt:ms(r.expires_at),runUntil:ms(r.run_until),outputExpiresAt:ms(r.output_expires_at),
    providerState:r.provider_state,writeState:r.write_state,executionId:r.execution_id,workerLeaseUntil:ms(r.lease_until),writeId:r.write_id,
    objectKey:r.object_key,text:r.prompt,refText:r.ref_text,
    cleanup:{referencePending:r.reference_pending,outputPending:r.output_pending},cleanupPending:r.reference_pending||r.output_pending}
}
function defaultConfig() {
  return process.env.CLOUD_AI_DATABASE_URL === undefined
    ? loadRuntimeDatabaseConfig() : loadProductionDatabaseConfig('runtime')
}
function createPostgresRepository({ config=defaultConfig(), pool:injectedPool, privateReferences=false,
  confirmReferenceErasure, sharedGpu=false, sharedGpuControllerPool, step6Provider, creditIntake,
  productionContract=config.transactionSettings !== undefined, mediaKey, limits:limitOverrides, additionalGrantSource, outboxRetry }={}) {
  const limits=Object.freeze({...DEFAULT_LIMITS,...limitOverrides})
  if(Object.values(limits).some(n=>!Number.isInteger(n)||n<1||n>2147483647))fail('invalid_request')
  const step6=step6For(step6Provider)
  if(step6Provider!==undefined&&(!step6||!privateReferences||sharedGpu))throw Error('invalid_step6_pilot_configuration')
  if(config.user!=='cloud_ai_app'||config.database!=='slipupclipz_cloud_ai')throw Error('Invalid runtime database role')
  if(additionalGrantSource && (!productionContract || config.ssl !== false || !['127.0.0.1','::1'].includes(config.host)))
    throw Error('invalid_credit_source_configuration')
  if(mediaKey!==undefined&&(!productionContract||!privateReferences||confirmReferenceErasure||
    !Buffer.isBuffer(mediaKey)||mediaKey.length!==32))throw Error('Invalid runtime media configuration')
  const one=async(c,sql,args=[])=> (await c.query(sql,args)).rows[0]
  const consentSQL=productionContract ? `(${verifiedConsentSQL} AND NOT EXISTS
    (SELECT 1 FROM cloud_ai.account_deletion_requests d WHERE d.account_id=j.account_id))` : verifiedConsentSQL
  const purchases=require('./purchases.cjs').purchaseOperations({tx,one,account,number,date,creditIntake,additionalGrantSource,productionContract,
    emitEvent:productionContract ? emitEvent : undefined})
  const settings=transactionSettings(config)
  const localSettings=['SET LOCAL search_path TO pg_catalog',
    ...Object.entries(settings).map(([name,value])=>`SET LOCAL ${name} = ${value}`)].join('; ')
  const pool=injectedPool||new Pool(runtimeConnectionConfig(config))
  const privateAudio=mediaKey && createPostgresAudioBroker({tx,one,key:mediaKey})
  const confirmErasure=privateAudio
    ? ({referenceId,writeId})=>tx(async c=>(await one(c,
      'SELECT cloud_ai.confirm_db_reference_erasure($1,$2) AS erased',[referenceId,writeId])).erased)
    : confirmReferenceErasure
  pool.on('error',()=>{}) // Never emit driver messages containing customer values.
  async function tx(fn, connectionPool=pool, attempts=3){
    for(let attempt=0;attempt<attempts;attempt++){
      let c,broken=false
      const onClientError=()=>{broken=true}
      try{
        c=await connectionPool.connect()
        // pg-pool's idle error listener is detached while a client is checked out.
        c.on?.('error',onClientError)
        await c.query('BEGIN ISOLATION LEVEL READ COMMITTED')
        await c.query(localSettings)
        const result=await fn(c)
        await c.query('COMMIT')
        return result
      }
      catch(e){if(c)try{await c.query('ROLLBACK')}catch{broken=true}
        if(['40001','40P01'].includes(e.code)&&attempt+1<attempts)continue
        if(e instanceof CloudError)throw e
        throw new CloudError('database_unavailable',503)
      }finally{if(c){c.off?.('error',onClientError);c.release(broken)}}
    }
  }
  async function account(c,owner){
    await c.query('INSERT INTO cloud_ai.accounts(account_id) VALUES($1) ON CONFLICT DO NOTHING',[owner])
    return one(c,'SELECT * FROM cloud_ai.accounts WHERE account_id=$1 FOR NO KEY UPDATE',[owner])
  }
  async function lockJob(c,id,owner){
    if(!uuid(id))fail('job_not_found',404)
    const found=await one(c,'SELECT account_id FROM cloud_ai.jobs WHERE job_id=$1',[id])
    if(!found||(owner&&found.account_id!==owner))fail('job_not_found',404)
    await account(c,found.account_id)
    await c.query('SELECT cloud_ai.lock_capacity()')
    // Prevent a concurrent trusted consent revocation from passing capture.
    await c.query('SELECT cloud_ai.lock_consent(consent_id) FROM cloud_ai.jobs WHERE job_id=$1',[id])
    const row=await one(c,'SELECT * FROM cloud_ai.jobs WHERE job_id=$1 FOR UPDATE',[id])
    if(owner&&row.scrubbed_at)fail('job_not_found',404)
    return row
  }
  async function ensureAccountOpen(c,owner){
    if(productionContract && await one(c,'SELECT 1 FROM cloud_ai.account_deletion_requests WHERE account_id=$1',[owner]))
      fail('cloud_access_denied',403)
  }
  async function permitted(c,j,at){return (await one(c,`SELECT ${consentSQL} AS allowed FROM cloud_ai.jobs j WHERE j.job_id=$1`,[j.job_id,date(at),privateReferences]))?.allowed===true}
  const consentRevoked=(c,owner,consentId)=>one(c,`SELECT 1 FROM cloud_ai.consents
    WHERE consent_id=$1 AND account_id=$2 AND status='revoked'`,[consentId,owner])
  async function enqueue(c,id,kind,at){
    await c.query(`INSERT INTO cloud_ai.outbox(outbox_id,job_id,kind,available_at) VALUES($1,$2,$3,$4)
      ON CONFLICT(job_id,kind) DO UPDATE SET completed=false,available_at=LEAST(cloud_ai.outbox.available_at,EXCLUDED.available_at)`,[randomUUID(),id,kind,date(at)])
  }
  // The caller holds the job lock also required by markDispatch. A missing
  // dispatch marker is durable proof that no provider request was started.
  async function releaseUndispatched(c,id,at){
    const changed=await c.query(`UPDATE cloud_ai.job_executions SET state='released',completed_at=$2,
      last_discover_disposition='absent_fenced',completion_evidence=jsonb_build_object(
        'executionId',execution_id,'terminal',true,'fenced',true,'durable',true,
        'disposition','absent_fenced','source','not_dispatched')
      WHERE job_id=$1 AND state='occupied' AND dispatch_started_at IS NULL`,[id,date(at)])
    if(!changed.rowCount)return false
    await c.query("UPDATE cloud_ai.jobs SET provider_state='released' WHERE job_id=$1",[id])
    return true
  }
  async function settle(c,j,{status,at,error,writeId,outputExpiresAt,canCapture}){
    if(!ACTIVE.has(j.status))return view(job(j))
    if(status==='succeeded'){
      const w=await one(c,'SELECT write_id,state FROM cloud_ai.job_writes WHERE job_id=$1',[j.job_id])
      if(!(j.status==='running'&&j.provider_state==='released'&&w?.write_id===writeId&&w.state==='closed'&&ms(j.run_until)>at&&outputExpiresAt>at&&await permitted(c,j,at)&&
        (!canCapture||canCapture()))){status='failed';error='generation_stopped'}
    }
    if(!['succeeded','failed','cancelled'].includes(status))fail('invalid_request')
    if(status==='failed'&&productionContract&&await consentRevoked(c,j.account_id,j.consent_id))error='consent_revoked'
    const success=status==='succeeded'
    if(productionContract&&j.provider_state==='occupied'&&await releaseUndispatched(c,j.job_id,at))
      j.provider_state='released'
    const changed=await c.query(`UPDATE cloud_ai.accounts SET held=held-$2,balance=balance-$3 WHERE account_id=$1 AND held>=$2`,[j.account_id,j.cost,success?j.cost:0])
    if(changed.rowCount!==1)fail('ledger_invariant',503)
    await c.query(`INSERT INTO cloud_ai.ledger_entries(entry_id,account_id,job_id,kind,credits,created_at) VALUES($1,$2,$3,$4,$5,$6)`,[`settle:${j.job_id}`,j.account_id,j.job_id,success?'capture':'release',j.cost,date(at)])
    const updated=await one(c,`UPDATE cloud_ai.jobs SET status=$2,error=$3,finished_at=$4,reference_pending=true,output_pending=$5,output_expires_at=$6
      WHERE job_id=$1 RETURNING *`,[j.job_id,status,error||null,date(at),!success,success?date(outputExpiresAt):null])
    await c.query('DELETE FROM cloud_ai.job_secrets WHERE job_id=$1',[j.job_id])
    if(productionContract)await emitEvent(c,`job.${status}`,j.account_id,j.job_id,at,success?j.cost:null)
    await enqueue(c,j.job_id,'cleanup_reference',at)
    if(!success)await enqueue(c,j.job_id,'cleanup_output',at)
    if(j.provider_state==='occupied'||j.write_state==='pending')await enqueue(c,j.job_id,'reconcile',at)
    if(success&&canCapture&&!canCapture())fail('generation_stopped')
    return view(job(updated))
  }
  async function replay(c,{owner,key,fingerprint}){
    const r=await one(c,'SELECT * FROM cloud_ai.jobs WHERE account_id=$1 AND idempotency_key=$2',[owner,key])
    if(!r)return null;if(r.fingerprint!==fingerprint)fail('idempotency_conflict',409);return view(job(r))
  }
  const port={
    ...(sharedGpu && {
      sharedGpuTransaction: mutate=>tx(async c=>{
        if (sharedGpuControllerPool) {
          const identity=await one(c,`SELECT session_user='cloud_ai_gpu_controller' AND current_user=session_user
            AND current_database()='slipupclipz_cloud_ai' AS trusted`)
          if (!identity.trusted) fail('database_unavailable',503)
        }
        // Same lock used by admission, job transitions and consent checks.
        await c.query('SELECT cloud_ai.lock_capacity()')
        const {state}=await one(c,'SELECT state FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE')
        const facts=await one(c,`SELECT
          floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS at,
          EXISTS(SELECT 1 FROM cloud_ai.jobs WHERE status IN ('queued','running')) AS queued,
          EXISTS(SELECT 1 FROM cloud_ai.job_executions WHERE state='occupied' AND dispatch_started_at IS NOT NULL) AS occupied`)
        const before=JSON.stringify(state)
        const result=mutate(state,{...facts,at:number(facts.at)})
        if(JSON.stringify(state)!==before)await c.query('UPDATE cloud_ai.shared_gpu SET state=$1 WHERE singleton',[state])
        return result
      },sharedGpuControllerPool),
      claimDispatchBatch:({workerId,at,limit})=>tx(async c=>{
        const {rows}=await c.query(`WITH candidates AS (
          SELECT o.outbox_id,j.created_at,j.account_id,
            row_number() OVER (PARTITION BY j.account_id ORDER BY j.created_at,j.job_id) AS owner_rank
          FROM cloud_ai.outbox o JOIN cloud_ai.jobs j USING(job_id)
          LEFT JOIN cloud_ai.job_executions e USING(job_id)
          WHERE o.kind='dispatch' AND NOT o.completed AND o.available_at<=$3
            AND (o.locked_until IS NULL OR o.locked_until<=$3)
            AND (j.status='queued' OR (j.status='running' AND e.dispatch_started_at IS NULL AND e.lease_until<=$3))
        ), locked AS (
          SELECT o.outbox_id FROM cloud_ai.outbox o JOIN candidates q USING(outbox_id)
          WHERE q.owner_rank=1 AND NOT o.completed AND o.available_at<=$3 AND (o.locked_until IS NULL OR o.locked_until<=$3)
          ORDER BY q.created_at,o.outbox_id LIMIT $4 FOR UPDATE OF o SKIP LOCKED
        )
        UPDATE cloud_ai.outbox o SET locked_by=$1,locked_until=$2,attempts=o.attempts+1
        FROM locked WHERE o.outbox_id=locked.outbox_id RETURNING o.*`,[workerId,date(at+300000),date(at),limit])
        return rows.map(r=>({id:r.outbox_id,jobId:r.job_id,lease:ms(r.locked_until)}))
      }),
    }),
    ...(privateReferences ? postgresReferences(tx,one,date,confirmErasure,productionContract,limits) : {}),
    ...(privateAudio && {privateAudio}),
    ...(productionContract && {
      ...deliveryOperations(tx,one,fn=>tx(fn,pool,1),outboxRetry),
      ...(privateAudio && maintenanceOperations({tx,one,date,settle,permitted,lockJob,releaseUndispatched,consentSQL})),
      recordConsent: ({owner,version})=>tx(async c=>{
        await account(c,owner)
        await ensureAccountOpen(c,owner)
        const row=await one(c,'SELECT * FROM cloud_ai.record_speaker_attestation($1,$2)',[owner,version])
        if(!row)fail('invalid_request')
        return {consentId:row.consent_id,expiresAt:ms(row.expires_at)}
      }),
      revokeConsent: ({owner,consentId})=>tx(async c=>{
        const row=await one(c,'SELECT cloud_ai.revoke_speaker_consent($1,$2) AS revoked',[consentId,owner])
        if(!row.revoked)fail('not_found',404)
        return {revoked:true}
      }),
      checkConsentRevocation: ({owner,consentId})=>tx(async c=>{
        if(await consentRevoked(c,owner,consentId))fail('consent_revoked',403)
      }),
      resolveAccount: subject=>tx(async c=>{
        if(typeof subject!=='string'||!subject.length||subject.length>512||/[\x00-\x1f\x7f]/.test(subject))fail('unauthenticated',401)
        await c.query(`INSERT INTO cloud_ai.accounts(account_id,auth0_subject) VALUES($1,$2)
          ON CONFLICT(auth0_subject) DO NOTHING`,[randomUUID(),subject])
        return (await one(c,'SELECT account_id FROM cloud_ai.accounts WHERE auth0_subject=$1',[subject])).account_id
      }),
      requestAccountDeletion: ({owner,at})=>tx(async c=>{
        await account(c,owner)
        await c.query(`INSERT INTO cloud_ai.account_deletion_requests(request_id,account_id,requested_at) VALUES($1,$2,$3)
          ON CONFLICT(account_id) DO NOTHING`,[randomUUID(),owner,date(at)])
        const row=await one(c,'SELECT request_id,completed_at FROM cloud_ai.account_deletion_requests WHERE account_id=$1',[owner])
        return {requestId:row.request_id,state:row.completed_at?'completed':'requested',retained:['ledger','purchase','consent']}
      }),
    }),
    purchaseContract:'catalog-v1', async close(){try{await pool.end()}finally{privateAudio?.close()}},
    replay:args=>tx(c=>replay(c,args)),
    ...(step6 && {
      findStep6Job: ({owner,key}) => tx(async c => {
        const row = await one(c,'SELECT * FROM cloud_ai.jobs WHERE account_id=$1 AND idempotency_key=$2',[owner,key])
        return row ? view(job(row)) : null
      }),
      step6Capture: id => tx(c => one(c,`SELECT j.status,l.kind,e.execution_id,e.completion_evidence
        FROM cloud_ai.jobs j LEFT JOIN cloud_ai.ledger_entries l ON l.job_id=j.job_id AND l.entry_id='settle:'||j.job_id::text
        LEFT JOIN cloud_ai.job_executions e ON e.job_id=j.job_id WHERE j.job_id=$1`,[id])),
    }),
    balance:({owner})=>tx(async c=>{const a=await one(c,'SELECT balance,held FROM cloud_ai.accounts WHERE account_id=$1',[owner]);return {available:a?number(a.balance)-number(a.held):0,reserved:a?number(a.held):0}}),
    get:({id})=>tx(async c=>!uuid(id)?null:job(await one(c,`SELECT j.*,e.execution_id,e.lease_until,w.write_id,w.object_key FROM cloud_ai.jobs j
      LEFT JOIN cloud_ai.job_executions e USING(job_id) LEFT JOIN cloud_ai.job_writes w USING(job_id) WHERE j.job_id=$1`,[id]))),
    getOwned:({id,owner})=>tx(async c=>{if(!uuid(id))fail('job_not_found',404);const r=await one(c,'SELECT * FROM cloud_ai.jobs WHERE job_id=$1 AND account_id=$2',[id,owner]);if(!r||r.scrubbed_at)fail('job_not_found',404);return view(job(r))}),
    getOwnedByKey:({owner,key})=>tx(async c=>{
      const r=await one(c,'SELECT * FROM cloud_ai.jobs WHERE account_id=$1 AND idempotency_key=$2',[owner,key])
      if(!r)fail('job_not_found',404)
      return view(job(r))
    }),
    admit:args=>tx(async c=>{
      const {owner,request:r,fingerprint,ref,policy:p,at,referenceRequestDigest}=args
      const a=await account(c,owner),prior=await replay(c,{owner,key:r.key,fingerprint});if(prior)return prior
      await ensureAccountOpen(c,owner)
      await c.query('SELECT cloud_ai.lock_capacity()')
      if(sharedGpu){
        const ready=await one(c,`SELECT state->'lease'->>'phase'='ready'
          AND NOT (state->>'disabled')::boolean
          AND (state->'lease'->>'deadline')::bigint > extract(epoch FROM clock_timestamp())*1000 + $1
          AND (state->'lease'->>'lastObservationAt')::bigint + 60000 > extract(epoch FROM clock_timestamp())*1000
          AS allowed FROM cloud_ai.shared_gpu WHERE singleton`,[p.jobTtlMs])
        if(ready?.allowed!==true)fail('cloud_worker_not_ready',409)
      }
      const cap=await one(c,'SELECT * FROM cloud_ai.cloud_capacity WHERE id=1')
      const upload=privateReferences && await one(c,'SELECT * FROM cloud_ai.reference_uploads WHERE reference_id=$1 FOR UPDATE',[r.referenceId])
      const reference=await one(c,'SELECT * FROM cloud_ai.media_references WHERE reference_id=$1 FOR UPDATE',[r.referenceId])
      if(!reference||reference.account_id!==owner||reference.sha256!==ref.sha256||reference.byte_length!==ref.bytes||reference.duration_ms!==ref.durationMs||reference.immutable_version!==ref.version||ms(reference.expires_at)<=at)fail('invalid_reference')
      await c.query('SELECT cloud_ai.lock_consent($1)',[r.consentId])
      const consent=await one(c,'SELECT * FROM cloud_ai.consents WHERE consent_id=$1',[r.consentId])
      if(productionContract&&consent?.account_id===owner&&consent.status==='revoked')fail('consent_revoked',403)
      if(!consent||consent.account_id!==owner||consent.reference_sha256!==ref.sha256||consent.status!=='verified'||
        consent.scope!=='voice-cloning'||!consent.evidence_id||ms(consent.expires_at)<=at||
        (consent.consent_version&&consent.reference_sha256==='0'.repeat(64)))fail('verified_permission_required',403)
      if(reference.claimed_job_id)fail('reference_already_used',409)
      if((privateReferences||referenceRequestDigest||reference.immutable_version.startsWith('private:'))&&(!upload||upload.state!=='ready'||
        upload.account_id!==owner||upload.consent_id!==r.consentId||upload.request_digest!==referenceRequestDigest||
        upload.sha256!==ref.sha256||`private:${upload.write_id}`!==ref.version||ms(upload.expires_at)<=at))fail('verified_permission_required',403)
      if(!productionContract)await c.query('DELETE FROM cloud_ai.account_submissions WHERE account_id=$1 AND submitted_at<=$2',[owner,date(at-WINDOW_MS)])
      await checkWindow(c,{owner,at,limit:productionContract?limits.maxJobsPerMinute:Math.min(cap.max_jobs_per_minute,p.maxJobsPerMinute)})
      const counts=await one(c,`SELECT count(*)::int AS global,count(*) FILTER(WHERE account_id=$1)::int AS own,
        min(LEAST(expires_at,run_until)) FILTER(WHERE account_id=$1 AND status IN ('queued','running')) AS own_due,
        min(LEAST(expires_at,run_until)) FILTER(WHERE status IN ('queued','running')) AS global_due
        FROM cloud_ai.jobs WHERE status IN ('queued','running') OR provider_state='occupied'`,[owner])
      const ownFull=counts.own>=(productionContract?limits.maxActivePerAccount:Math.min(cap.max_active_per_account,p.maxActivePerAccount))
      const globalFull=counts.global>=Math.min(cap.max_active_global,p.maxActiveGlobal)
      if(!productionContract&&(ownFull||globalFull))fail('concurrency_limited',429)
      if(ownFull||globalFull)rateLimited(Math.max(1000,
        ownFull?(ms(counts.own_due)??at)-at:0,globalFull?(ms(counts.global_due)??at)-at:0))
      if(a.spending_frozen||number(a.debt)>0)fail('spending_frozen',403)
      if(number(a.balance)-number(a.held)<p.creditsPerJob)fail('insufficient_credits',402)
      const id=randomUUID(),expires=Math.min(at+p.jobTtlMs,ref.expiresAt,ms(reference.expires_at))
      const j=await one(c,`INSERT INTO cloud_ai.jobs(job_id,account_id,idempotency_key,fingerprint,reference_id,reference_sha256,consent_id,cost,status,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$10) RETURNING *`,[id,owner,r.key,fingerprint,r.referenceId,ref.sha256,r.consentId,p.creditsPerJob,date(at),date(expires)])
      await c.query('INSERT INTO cloud_ai.job_secrets VALUES($1,$2,$3)',[id,r.text,r.refText])
      await c.query('INSERT INTO cloud_ai.account_submissions VALUES($1,$2,$3)',[owner,id,date(at)])
      await c.query('UPDATE cloud_ai.media_references SET claimed_job_id=$2 WHERE reference_id=$1',[r.referenceId,id])
      if(upload)await c.query("UPDATE cloud_ai.reference_uploads SET state='claimed' WHERE reference_id=$1",[r.referenceId])
      await c.query('UPDATE cloud_ai.accounts SET held=held+$2 WHERE account_id=$1',[owner,p.creditsPerJob])
      await c.query(`INSERT INTO cloud_ai.ledger_entries(entry_id,account_id,job_id,kind,credits,created_at) VALUES($1,$2,$3,'reserve',$4,$5)`,[`reserve:${id}`,owner,id,p.creditsPerJob,date(at)])
      await enqueue(c,id,'dispatch',at);return view(job(j))
    }),
    claim:({id,workerId,policy:p,at})=>tx(async c=>{
      if(!uuid(id))return null
      const exists=await one(c,'SELECT job_id FROM cloud_ai.jobs WHERE job_id=$1',[id]);if(!exists)return null
      const j=await lockJob(c,id);if(!ACTIVE.has(j.status))return null
      if(ms(j.expires_at)<=at||(j.status==='running'&&ms(j.run_until)<=at)||!await permitted(c,j,at)){await settle(c,j,{status:'failed',at,error:'expired_or_permission_revoked'});return null}
      let e=await one(c,'SELECT * FROM cloud_ai.job_executions WHERE job_id=$1 FOR UPDATE',[id])
      if(e){
        if(e.dispatch_started_at)return ms(e.lease_until)>at?null:{...job(j),executionId:e.execution_id,action:'reconcile_only'}
        if(e.worker_id!==workerId&&ms(e.lease_until)>at)return null
        await c.query('UPDATE cloud_ai.job_executions SET worker_id=$2,lease_until=$3 WHERE job_id=$1',[id,workerId,date(at+30000)])
      }else{
        const cap=await one(c,'SELECT max_active_global FROM cloud_ai.cloud_capacity WHERE id=1')
        const n=await one(c,"SELECT count(*)::int AS n FROM cloud_ai.job_executions WHERE state='occupied'")
        if(n.n>=Math.min(cap.max_active_global,p.maxActiveGlobal))return null
        e={execution_id:randomUUID()}
        await c.query(`INSERT INTO cloud_ai.job_executions(job_id,execution_id,state,worker_id,lease_until) VALUES($1,$2,'occupied',$3,$4)`,[id,e.execution_id,workerId,date(at+30000)])
        j.status='running';j.provider_state='occupied';j.run_until=date(Math.min(ms(j.expires_at),at+p.executionTimeoutMs))
        await c.query("UPDATE cloud_ai.jobs SET status='running',provider_state='occupied',run_until=$2 WHERE job_id=$1",[id,j.run_until])
      }
      const secrets=await one(c,'SELECT prompt,ref_text FROM cloud_ai.job_secrets WHERE job_id=$1',[id])
      return job({...j,...secrets,execution_id:e.execution_id})
    }),
    markDispatch:({id,executionId,workerId,at})=>tx(async c=>{
      const j=await lockJob(c,id);if(j.status!=='running'||ms(j.run_until)<=at||!await permitted(c,j,at))return false
      return (await c.query(`UPDATE cloud_ai.job_executions SET dispatch_started_at=$4,submit_state='submit_uncertain'
        WHERE job_id=$1 AND execution_id=$2 AND worker_id=$3 AND state='occupied' AND dispatch_started_at IS NULL AND lease_until>$4`,[id,executionId,workerId,date(at)])).rowCount===1
    }),
    heartbeat:({id,executionId,workerId,at})=>tx(c=>c.query(`UPDATE cloud_ai.job_executions SET lease_until=$4
      WHERE job_id=$1 AND execution_id=$2 AND worker_id=$3 AND EXISTS
      (SELECT 1 FROM cloud_ai.jobs j WHERE j.job_id=$1 AND j.status='running')`,[id,executionId,workerId,date(at+30000)])),
    recordProgress:({id,executionId})=>tx(async c=>(await c.query(`UPDATE cloud_ai.job_executions SET submit_state='submit_acknowledged',last_discover_disposition='in_progress'
      WHERE job_id=$1 AND execution_id=$2 AND state='occupied' AND dispatch_started_at IS NOT NULL`,[id,executionId])).rowCount===1),
    complete:({id,ack,at})=>tx(async c=>{
      if(!terminalAck(ack)||(ack.evidence?.kind===step6Kind&&!step6?.accepts(id,ack)))return false
      const j=await lockJob(c,id)
      const e=await one(c,'SELECT * FROM cloud_ai.job_executions WHERE job_id=$1 FOR UPDATE',[id])
      if(!e||e.execution_id!==ack.executionId)return false
      if(e.state==='released')return true
      const evidence={executionId:ack.executionId,terminal:true,fenced:true,durable:true,disposition:ack.disposition==='absent_fenced'?'absent_fenced':'terminal'}
      if(providerEvidence(ack))evidence.attestation=providerEvidence(ack)
      await c.query("UPDATE cloud_ai.job_executions SET state='released',completed_at=$2,completion_evidence=$3,last_discover_disposition=$4 WHERE job_id=$1",[id,date(at),evidence,evidence.disposition])
      await c.query("UPDATE cloud_ai.jobs SET provider_state='released' WHERE job_id=$1",[id])
      if(evidence.disposition==='absent_fenced')await settle(c,{...j,provider_state:'released'},{status:'failed',at,error:'generation_stopped'})
      return true
    }),
    beginWrite:({id,policy:p,at,resultSha256,deadline})=>tx(async c=>{
      const j=await lockJob(c,id)
      if(j.status!=='running'||j.provider_state!=='released'||ms(j.run_until)<=at||!await permitted(c,j,at))fail('generation_stopped')
      const e=await one(c,'SELECT execution_id,completion_evidence FROM cloud_ai.job_executions WHERE job_id=$1',[id])
      const proof=e?.completion_evidence
      if(!e||proof?.disposition==='absent_fenced'||
        (Boolean(step6)!==(proof?.attestation?.kind===step6Kind))||(proof?.attestation &&
        (!resultSha256||proof.attestation.resultSha256!==resultSha256)))fail('provider_output_unverified')
      const prior=await one(c,'SELECT * FROM cloud_ai.job_writes WHERE job_id=$1',[id])
      if(prior)return {id:prior.write_id,until:ms(j.run_until),objectKey:prior.object_key}
      const writeId=randomUUID(),key=`tmp/outputs/${id}/${writeId}`,until=Math.min(ms(j.expires_at),at+p.storageTimeoutMs,deadline??Infinity)
      await c.query("INSERT INTO cloud_ai.job_writes VALUES($1,$2,$3,'pending',$4)",[id,e.execution_id,writeId,key])
      await c.query("UPDATE cloud_ai.jobs SET write_state='pending',run_until=$2 WHERE job_id=$1",[id,date(until)])
      return {id:writeId,until,objectKey:key}
    }),
    closeWrite:({id,writeId,at})=>tx(async c=>{
      const j=await lockJob(c,id),w=await one(c,'SELECT * FROM cloud_ai.job_writes WHERE job_id=$1 FOR UPDATE',[id])
      if(!w||w.write_id!==writeId)fail('generation_stopped')
      await c.query("UPDATE cloud_ai.job_writes SET state='closed' WHERE job_id=$1",[id])
      const terminal=!ACTIVE.has(j.status)
      await c.query("UPDATE cloud_ai.jobs SET write_state='closed',output_pending=output_pending OR $2 WHERE job_id=$1",[id,terminal])
      if(terminal)await enqueue(c,id,'cleanup_output',at)
      return terminal
    }),
    settle:args=>tx(async c=>settle(c,await lockJob(c,args.id,args.owner),args)),
    authorizeOutput:({id,owner,at})=>tx(async c=>{
      if(!uuid(id))fail('job_not_found',404)
      const j=await one(c,'SELECT * FROM cloud_ai.jobs WHERE job_id=$1 AND account_id=$2',[id,owner]);if(!j||j.scrubbed_at)fail('job_not_found',404)
      if(j.status!=='succeeded'||ms(j.output_expires_at)<=at)fail('output_unavailable',410)
      if(!await permitted(c,j,at)){
        if(productionContract&&await consentRevoked(c,owner,j.consent_id))fail('consent_revoked',403)
        fail('verified_permission_required',403)
      }
      const write=await one(c,"SELECT write_id,object_key FROM cloud_ai.job_writes WHERE job_id=$1 AND state='closed'",[id])
      if(privateReferences&&!write)fail('output_unavailable',410)
      return write && {writeId:write.write_id,objectKey:write.object_key}
    }),
    authorizeCleanup:({id,kind,at})=>tx(async c=>{
      const j=await lockJob(c,id);if(ACTIVE.has(j.status))return null
      if(kind==='reference'){
        if(!j.reference_pending||j.provider_state==='occupied')return null
        const r=await one(c,'SELECT claimed_job_id,immutable_version FROM cloud_ai.media_references WHERE reference_id=$1',[j.reference_id])
        if(r?.claimed_job_id!==id){await c.query('UPDATE cloud_ai.jobs SET reference_pending=false WHERE job_id=$1',[id]);return null}
        const writeId=r.immutable_version.startsWith('private:') ? r.immutable_version.slice('private:'.length) : undefined
        return {owner:j.account_id,referenceId:j.reference_id,objectKey:`tmp/references/${j.reference_id}`,writeId}
      }
      if(!j.output_pending||(j.status==='succeeded'&&ms(j.output_expires_at)>at))return null
      const w=await one(c,'SELECT * FROM cloud_ai.job_writes WHERE job_id=$1',[id])
      if(!w){await c.query('UPDATE cloud_ai.jobs SET output_pending=false WHERE job_id=$1',[id]);return null}
      return {owner:j.account_id,writeId:w.write_id,objectKey:w.object_key,pending:w.state==='pending'}
    }),
    acknowledgeCleanup:({id,kind,intent})=>{
      if(kind==='reference'&&intent.writeId)return port.acknowledgeReference({referenceId:intent.referenceId,writeId:intent.writeId})
      return tx(async c=>{
        const j=await lockJob(c,id)
        if(kind==='reference'&&j.reference_pending&&j.provider_state!=='occupied'){
          await c.query('UPDATE cloud_ai.jobs SET reference_pending=false WHERE job_id=$1',[id])
        }
        if(kind==='output'&&!intent.pending&&j.write_state!=='pending')await c.query('UPDATE cloud_ai.jobs SET output_pending=false WHERE job_id=$1',[id])
      })
    },
    sweep:async({at,workerId})=>{
      const claimed=await tx(async c=>(await c.query(`UPDATE cloud_ai.scheduler_leases SET locked_by=$1,locked_until=$2 WHERE name='reconcile_due_jobs'
        AND (locked_until IS NULL OR locked_until<=$3)`,[workerId,date(at+30000),date(at)])).rowCount===1)
      if(!claimed)return []
      try{
        const due=await tx(async c=>(await c.query(`SELECT j.job_id FROM cloud_ai.jobs j WHERE status IN ('queued','running')
          AND (expires_at<=$2 OR (status='running' AND run_until<=$2) OR NOT ${consentSQL}) ORDER BY expires_at,job_id LIMIT $1`,[100,date(at),privateReferences])).rows)
        for(const r of due)await tx(async c=>{const j=await lockJob(c,r.job_id);if(ACTIVE.has(j.status)&&(ms(j.expires_at)<=at||(j.status==='running'&&ms(j.run_until)<=at)||!await permitted(c,j,at)))await settle(c,j,{status:'failed',at,error:'expired_or_permission_revoked'})})
        const expired=await tx(async c=>(await c.query(`SELECT j.job_id FROM cloud_ai.jobs j WHERE status='succeeded' AND NOT output_pending
          ${privateAudio ? `AND EXISTS(SELECT FROM cloud_ai.job_writes w JOIN cloud_ai.private_media_objects m USING(write_id)
            WHERE w.job_id=j.job_id AND m.ciphertext IS NOT NULL)` : ''}
          AND
          (output_expires_at<=$2 OR NOT ${consentSQL}) ORDER BY output_expires_at,job_id LIMIT $1`,[100,date(at),privateReferences])).rows)
        for(const r of expired)await tx(async c=>{
          const j=await lockJob(c,r.job_id)
          if(j.scrubbed_at||j.output_pending||j.status!=='succeeded'||(ms(j.output_expires_at)>at&&await permitted(c,j,at)))return
          await c.query('UPDATE cloud_ai.jobs SET output_pending=true,output_expires_at=LEAST(output_expires_at,$2) WHERE job_id=$1',[r.job_id,date(at)])
          await enqueue(c,r.job_id,'cleanup_output',at)
        })
        return await tx(async c=>{
          const ids=(await c.query(`SELECT j.job_id FROM cloud_ai.jobs j WHERE status NOT IN ('queued','running') AND
            (reference_pending OR output_pending OR provider_state='occupied' OR write_state='pending')
            ORDER BY (SELECT min(o.available_at) FROM cloud_ai.outbox o WHERE o.job_id=j.job_id AND NOT o.completed AND o.kind<>'dispatch'),j.job_id LIMIT 100`)).rows.map(r=>r.job_id)
          // Move unresolved work to the back of the durable schedule so a page
          // full of unknown providers cannot starve later cleanup jobs.
          if(ids.length)await c.query(`UPDATE cloud_ai.outbox SET available_at=GREATEST(available_at,$2)
            WHERE job_id=ANY($1::uuid[]) AND NOT completed AND kind<>'dispatch'`,[ids,date(at+1000)])
          return ids
        })
      }finally{await tx(c=>c.query("UPDATE cloud_ai.scheduler_leases SET locked_by=NULL,locked_until=NULL,last_completed_at=$2 WHERE name='reconcile_due_jobs' AND locked_by=$1",[workerId,date(at)]))}
    },
    claimOutbox:({workerId,at,maintenanceOnly=false})=>tx(async c=>{
      const r=await one(c,`UPDATE cloud_ai.outbox SET locked_by=$1,locked_until=$2,attempts=attempts+1 WHERE outbox_id=(SELECT outbox_id FROM cloud_ai.outbox
        WHERE NOT completed AND available_at<=$3 AND (NOT $4::boolean OR kind<>'dispatch'
          OR EXISTS(SELECT 1 FROM cloud_ai.jobs j WHERE j.job_id=cloud_ai.outbox.job_id AND j.status NOT IN ('queued','running')))
        AND (locked_until IS NULL OR locked_until<=$3) ORDER BY available_at,outbox_id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`,[workerId,date(at+30000),date(at),maintenanceOnly])
      return r?{id:r.outbox_id,jobId:r.job_id,kind:r.kind,lease:ms(r.locked_until)}:null
    }),
    finishOutbox:({id,workerId,lease,at,ok})=>tx(async c=>{
      const e=await one(c,'SELECT * FROM cloud_ai.outbox WHERE outbox_id=$1 AND locked_by=$2 AND locked_until=$3 FOR UPDATE',[id,workerId,date(lease)]);if(!e)return
      const j=await one(c,'SELECT * FROM cloud_ai.jobs WHERE job_id=$1',[e.job_id])
      const execution=await one(c,'SELECT dispatch_started_at FROM cloud_ai.job_executions WHERE job_id=$1',[e.job_id])
      const dispatched=!!execution?.dispatch_started_at
      const complete=ok&&(e.kind==='dispatch'?(!ACTIVE.has(j.status)||dispatched):e.kind==='reconcile'?j.provider_state!=='occupied'&&j.write_state!=='pending':e.kind==='cleanup_reference'?!j.reference_pending:!j.output_pending)
      await c.query(`UPDATE cloud_ai.outbox SET completed=$2,locked_by=NULL,locked_until=NULL,available_at=$3,last_error=$4 WHERE outbox_id=$1`,[id,complete,date(at+Math.min(300000,1000*2**Math.min(e.attempts,8))),ok?null:'worker_operation_failed'])
      if(e.kind==='dispatch'&&dispatched&&j.provider_state==='occupied')await enqueue(c,e.job_id,'reconcile',at+30000)
    }),
  }
  Object.assign(port,purchases)
  return Object.freeze(port)
}
module.exports={createPostgresRepository}
