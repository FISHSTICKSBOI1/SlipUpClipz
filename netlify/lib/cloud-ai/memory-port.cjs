'use strict'
// Compatibility port for TEST-ONLY snapshot repositories. Never a production adapter.
const { randomUUID } = require('node:crypto')
const { ACTIVE, fail, view, permission, terminalAck, providerEvidence } = require('./domain.cjs')
const { referenceMemory } = require('./reference-memory.cjs')
const refresh = j => { j.cleanupPending = j.cleanup.referencePending || j.cleanup.outputPending }
const wallet = (s, owner) => {
  if (!s.accounts.has(owner)) s.accounts.set(owner, { balance: 0, held: 0, submissions: [] })
  return s.accounts.get(owner)
}
function owned(s, owner, id) { const j=s.jobs.get(id); if (!j || j.owner!==owner) fail('job_not_found',404); return j }
function finish(s,j,status,at,error) {
  if (!ACTIVE.has(j.status)) return false
  const a=wallet(s,j.owner); a.held-=j.cost; if(status==='succeeded') a.balance-=j.cost
  if(a.held<0 || a.balance<a.held) throw Error('Ledger invariant violated')
  s.ledger.push({id:`settle:${j.id}`,owner:j.owner,jobId:j.id,kind:status==='succeeded'?'capture':'release',credits:j.cost,at})
  Object.assign(j,{status,error,finishedAt:at,updatedAt:at,cleanup:{referencePending:true,outputPending:true}})
  delete j.text; delete j.refText; refresh(j); return true
}
function memoryPort(repository, sharedGpu = false) {
  const tx=fn=>repository.transaction(fn)
  const replay=(s,owner,key,fingerprint)=>{
    const id=s.requestKeys.get(`${owner}:${key}`); if(!id)return null
    const j=s.jobs.get(id);if(j.fingerprint!==fingerprint)fail('idempotency_conflict',409);return view(j)
  }
  return {
    ...referenceMemory(tx),
    replay: ({owner,key,fingerprint})=>tx(s=>replay(s,owner,key,fingerprint)),
    admit: ({owner,request,fingerprint,ref,policy:p,at,referenceRequestDigest})=>tx(s=>{
      const prior=replay(s,owner,request.key,fingerprint);if(prior)return prior
      if(sharedGpu && !sharedGpuReady(s.sharedGpu,at,p.jobTtlMs))fail('cloud_worker_not_ready',409)
      if(ref.expiresAt<=at)fail('invalid_reference')
      const j={id:randomUUID(),owner,referenceId:request.referenceId,referenceSha256:ref.sha256,consentId:request.consentId,
        text:request.text,refText:request.refText,fingerprint,cost:p.creditsPerJob,status:'queued',createdAt:at,
        expiresAt:Math.min(at+p.jobTtlMs,ref.expiresAt),cleanupPending:false,cleanup:{referencePending:false,outputPending:false},providerState:'not_started',writeState:'none'}
      if(!permission(s,j,at))fail('verified_permission_required',403)
      if(s.references.has(j.referenceId))fail('reference_already_used',409)
      const upload=s.uploads?.get(j.referenceId)
      if((upload||referenceRequestDigest)&&(!upload||upload.state!=='ready'||upload.owner!==owner||
        upload.sha256!==ref.sha256||upload.writeId!==ref.version||upload.expiresAt<=at||
        upload.consentId!==j.consentId||upload.requestDigest!==referenceRequestDigest))fail('verified_permission_required',403)
      const a=wallet(s,owner);a.submissions=a.submissions.filter(t=>t>at-60000)
      if(a.submissions.length>=p.maxJobsPerMinute)fail('rate_limited',429)
      const active=[...s.jobs.values()].filter(j=>ACTIVE.has(j.status)||j.providerState==='occupied')
      if(active.length>=p.maxActiveGlobal||active.filter(j=>j.owner===owner).length>=p.maxActivePerAccount)fail('concurrency_limited',429)
      if(a.balance-a.held<j.cost)fail('insufficient_credits',402)
      a.held+=j.cost;a.submissions.push(at);s.jobs.set(j.id,j);s.references.set(j.referenceId,j.id);s.requestKeys.set(`${owner}:${request.key}`,j.id)
      if(upload)upload.state='claimed'
      s.ledger.push({id:`reserve:${j.id}`,owner,jobId:j.id,kind:'reserve',credits:j.cost,at});return view(j)
    }),
    ...(sharedGpu && {
      claimDispatchBatch:({limit})=>tx(s=>{
        const owners=new Set()
        return [...s.jobs.values()].filter(job=>{
          if(job.status!=='queued'||owners.has(job.owner))return false
          owners.add(job.owner);return true
        }).slice(0,limit).map(job=>({jobId:job.id}))
      }),
    }),
    get: ({id})=>tx(s=>s.jobs.get(id)),
    getOwned: ({owner,id})=>tx(s=>view(owned(s,owner,id))),
    getOwnedByKey: ({owner,key})=>tx(s=>view(owned(s,owner,s.requestKeys.get(`${owner}:${key}`)))),
    balance: ({owner})=>tx(s=>{const a=s.accounts.get(owner);return {available:a?a.balance-a.held:0,reserved:a?.held||0}}),
    claim: ({id,workerId,policy:p,at})=>tx(s=>{
      const j=s.jobs.get(id);if(!j||j.status!=='queued')return null
      if(j.expiresAt<=at||!permission(s,j,at)){finish(s,j,'failed',at,'expired_or_permission_revoked');return null}
      if([...s.jobs.values()].filter(j=>j.providerState==='occupied').length>=p.maxActiveGlobal)return null
      Object.assign(j,{status:'running',updatedAt:at,providerState:'occupied',executionId:randomUUID(),workerId,
        workerLeaseUntil:at+30_000,runUntil:Math.min(j.expiresAt,at+p.executionTimeoutMs)})
      return j
    }),
    markDispatch: ({id,executionId,workerId})=>tx(s=>{const j=s.jobs.get(id);if(j?.status!=='running'||j.executionId!==executionId||j.workerId!==workerId||j.dispatchStarted)return false;j.dispatchStarted=true;return true}),
    complete: ({id,ack,at})=>tx(s=>{
      const j=s.jobs.get(id);if(!terminalAck(ack)||!j?.executionId||j.executionId!==ack.executionId)return false
      if(j.providerState==='released')return true
      j.providerCompletion={executionId:ack.executionId,terminal:true,fenced:true,durable:true,recordedAt:at,disposition:ack.disposition}
      if(providerEvidence(ack))j.providerCompletion.attestation=providerEvidence(ack)
      j.providerState='released';return true
    }),
    beginWrite: ({id,at,policy:p,resultSha256})=>tx(s=>{
      const j=s.jobs.get(id);if(j.status!=='running'||j.providerState!=='released'||j.runUntil<=at||!permission(s,j,at))fail('generation_stopped')
      const proof=j.providerCompletion
      if(proof?.disposition==='absent_fenced'||(proof?.attestation &&
        (!resultSha256||proof.attestation.resultSha256!==resultSha256)))fail('provider_output_unverified')
      j.writeState='pending';j.writeId=randomUUID();j.runUntil=Math.min(j.expiresAt,at+p.storageTimeoutMs)
      return {id:j.writeId,until:j.runUntil,objectKey:`tmp/outputs/${id}/${j.writeId}`}
    }),
    closeWrite: ({id,writeId})=>tx(s=>{
      const j=s.jobs.get(id);if(j.writeId!==writeId)fail('generation_stopped');j.writeState='closed'
      if(!ACTIVE.has(j.status)){j.cleanup.outputPending=true;refresh(j);return true}return false
    }),
    settle: ({id,owner,status,at,error,writeId,outputExpiresAt})=>tx(s=>{
      const j=owner?owned(s,owner,id):s.jobs.get(id)
      if(status==='succeeded' && !(j.status==='running'&&j.writeId===writeId&&j.writeState==='closed'&&j.runUntil>at&&outputExpiresAt>at&&permission(s,j,at))){status='failed';error='generation_stopped'}
      if(status==='succeeded'&&ACTIVE.has(j.status))j.outputExpiresAt=outputExpiresAt
      finish(s,j,status,at,error);return view(j)
    }),
    authorizeOutput: ({id,owner,at})=>tx(s=>{const j=owned(s,owner,id);if(j.status!=='succeeded'||j.outputExpiresAt<=at)fail('output_unavailable',410);if(!permission(s,j,at))fail('verified_permission_required',403)
      return {writeId:j.writeId,objectKey:`tmp/outputs/${id}/${j.writeId}`}
    }),
    authorizeCleanup: ({id,kind,at})=>tx(s=>{
      const j=s.jobs.get(id);if(!j||ACTIVE.has(j.status))return null
      if(kind==='reference'){
        if(!j.cleanup.referencePending||j.providerState==='occupied')return null
        if(s.references.get(j.referenceId)!==id){j.cleanup.referencePending=false;refresh(j);return null}
        return {owner:j.owner,referenceId:j.referenceId,objectKey:`tmp/references/${j.referenceId}`,writeId:s.uploads?.get(j.referenceId)?.writeId}
      }
      if(!j.cleanup.outputPending||(j.status==='succeeded'&&j.outputExpiresAt>at))return null
      return {owner:j.owner,writeId:j.writeId,pending:j.writeState==='pending',objectKey:j.writeId?`tmp/outputs/${id}/${j.writeId}`:undefined}
    }),
    acknowledgeCleanup: ({id,kind,intent})=>tx(s=>{
      const j=s.jobs.get(id)
      if(kind==='reference'&&j.providerState!=='occupied'){
        j.cleanup.referencePending=false
        const upload=s.uploads?.get(j.referenceId)
        if(upload && upload.writeId===intent.writeId)upload.state='deleted'
      }
      if(kind==='output')j.cleanup.outputPending=intent.pending||j.writeState==='pending'
      refresh(j)
    }),
    sweep: ({at})=>tx(s=>{
      for(const j of s.jobs.values()){
        if(ACTIVE.has(j.status)&&(j.expiresAt<=at||(j.status==='running'&&j.runUntil<=at)||!permission(s,j,at)))finish(s,j,'failed',at,'expired_or_permission_revoked')
        if(j.status==='succeeded'&&!permission(s,j,at)){j.outputExpiresAt=at;j.cleanup.outputPending=true;refresh(j)}
      }
      return [...s.jobs.values()].filter(j=>!ACTIVE.has(j.status)&&(j.cleanupPending||j.providerState==='occupied'||j.writeState==='pending')).map(j=>j.id)
    }),
    grantPurchase: ({receipt:r,at,signal})=>tx(s=>{
      if(signal?.aborted)fail('generation_stopped')
      const key=`${r.provider}:${r.transactionId}`,prior=s.receipts.get(key)
      if(prior){if(prior.owner!==r.owner||prior.credits!==r.credits)fail('purchase_conflict',409);return {applied:false}}
      const a=wallet(s,r.owner);if(!Number.isSafeInteger(a.balance+r.credits))fail('credit_limit');a.balance+=r.credits
      s.receipts.set(key,{owner:r.owner,credits:r.credits});s.ledger.push({id:`purchase:${key}`,owner:r.owner,kind:'purchase',credits:r.credits,at});return {applied:true}
    }),
  }
}
function sharedGpuReady(state,at,jobTtlMs) {
  const lease=state?.lease
  return !state?.disabled&&lease?.phase==='ready'&&lease.deadline>at+jobTtlMs&&at-lease.lastObservationAt<60_000
}
module.exports={memoryPort}
