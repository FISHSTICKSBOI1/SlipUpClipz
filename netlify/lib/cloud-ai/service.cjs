'use strict'
const { createHash, randomUUID } = require('node:crypto')
const { ACTIVE, CloudError, fail, identifier, view, terminalAck } = require('./domain.cjs')
const { memoryPort } = require('./memory-port.cjs')
const { createReferences, requestDigest } = require('./references.cjs')
const { createSharedGpu } = require('./shared-gpu.cjs')
const { batchDispatch } = require('./dispatch-batch.cjs')
const { isIsolatedHostedProvider, syntheticPolicyFor, step6For, step6Kind, isUnavailableProvider } = require('./provider/capabilities.cjs')
const MODEL = Object.freeze({
  id: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base',
  temperature: 1.05,
  subtalker_temperature: 1.05,
})
const DEFAULT_POLICY = Object.freeze({
  creditsPerJob: 1, // Test accounting unit, NOT a published price.
  maxActivePerAccount: 1,
  maxActiveGlobal: 4,
  maxJobsPerMinute: 5,
  jobTtlMs: 300_000,
  executionTimeoutMs: 180_000,
  storageTimeoutMs: 30_000,
  reconciliationTimeoutMs: 5_000,
  paymentVerificationTimeoutMs: 15_000,
  outputTtlMs: 900_000,
  referenceTtlMs: 300_000,
})

async function bounded(operation, ms, code, signal) {
  if (ms <= 0) throw new CloudError(code)
  const controller = new AbortController()
  let timer, stop
  const stopped = new Promise((_, reject) => {
    const rejectWith = error => { controller.abort(); reject(error) }
    stop = () => rejectWith(new CloudError('generation_stopped'))
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
    timer = setTimeout(() => rejectWith(new CloudError(code)), Math.max(1, ms))
  })
  try {
    return await Promise.race([stopped, Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new CloudError('generation_stopped')
      return operation(controller.signal)
    })])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

// Persistence operations are atomic; external I/O never runs inside them.
function createCloudService({ repository, authenticate, verifyPurchase, media, referenceStorage, provider,
  now=Date.now, policy:overrides={}, sharedGpu }) {
  if(!repository || (authenticate!==undefined&&typeof authenticate!=='function') || !media || !provider?.generate)throw Error('Cloud server dependencies are required')
  const port=repository.transaction ? memoryPort(repository, !!sharedGpu) : repository
  const batchSize=sharedGpu?.maxBatchSize ?? 4
  const hosted=isIsolatedHostedProvider(provider)
  const unavailable=isUnavailableProvider(provider)
  const step6=step6For(provider)
  const syntheticPilot=step6?.syntheticPolicy ?? syntheticPolicyFor(provider)
  if(step6 && (sharedGpu || verifyPurchase || !referenceStorage || repository.transaction)) {
    throw Error('invalid_step6_pilot_configuration')
  }
  if(hosted && (sharedGpu?.isolatedHostedPilot!==true || batchSize!==1 || verifyPurchase)) {
    throw Error('invalid_hosted_pilot_configuration')
  }
  if(sharedGpu && (![1,2,3,4,8].includes(batchSize) || (batchSize===8&&sharedGpu.experimentalBurst!==true) ||
    typeof port.claimDispatchBatch!=='function' || (!hosted&&provider.kind!=='in-process-simulation') ||
    typeof provider.generateBatch!=='function' || typeof provider.reconcile!=='function' || !referenceStorage)) {
    throw Error('invalid_shared_dispatch_configuration')
  }
  const lifecycle=sharedGpu && createSharedGpu({repository,provider,config:sharedGpu})
  const policy=Object.freeze({...DEFAULT_POLICY,...overrides})
  for(const n of Object.values(policy))if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid cloud policy')
  const controllers=new Map(),workerId=randomUUID()
  const verifiedPrincipals=new WeakMap()
  async function principal(token){
    const verified=verifiedPrincipals.get(token)
    if(verified)return verified
    let p;try{p=await authenticate(token)}catch{fail('unauthenticated',401)}
    if(!p||typeof p.subject!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(p.subject)||!Number.isFinite(p.expiresAt)||p.expiresAt<=now())fail('unauthenticated',401)
    if(p.cloudAllowed!==true || (syntheticPilot && !syntheticPilot.accounts.includes(p.subject)))fail('cloud_access_denied',403);return p.subject
  }
  const references = referenceStorage && createReferences({ port, storage: referenceStorage, principal, bounded, now, policy, syntheticPilot })
  function text(v,n){if(typeof v!=='string'||!v.trim()||v.length>n)fail('invalid_request');return v.trim()}
  async function createJob(token,input){
    const owner=await principal(token)
    const checkRevocation=verifiedPrincipals.has(token) && port.checkConsentRevocation
    if(unavailable){
      if(checkRevocation && typeof input?.consentId==='string' && /^[A-Za-z0-9_-]{1,100}$/.test(input.consentId))
        await checkRevocation({owner,consentId:input.consentId})
      fail('capacity_unavailable',503)
    }
    const request={key:identifier(input?.idempotencyKey),referenceId:identifier(input?.referenceId),consentId:identifier(input?.consentId),text:text(input?.text,500),refText:text(input?.refText,300)}
    syntheticPilot?.assertPrompt(owner,request)
    const fingerprint=createHash('sha256').update(JSON.stringify(request)).digest('hex')
    const replay=()=>port.replay({owner,key:request.key,fingerprint})
    if(step6)return step6.admit(replay,reserve)
    return await replay() ?? reserve()

    async function reserve(){
      if(checkRevocation)await checkRevocation({owner,consentId:request.consentId})
      const ref=references
        ? await port.inspectStagedReference({owner,referenceId:request.referenceId,at:now()})
        : await bounded(signal=>media.inspectReference(request.referenceId,owner,{signal}),policy.storageTimeoutMs,'storage_timeout')
      if(!ref||ref.owner!==owner||ref.immutable!==true||!/^[a-f0-9]{64}$/.test(ref.sha256)||!Number.isSafeInteger(ref.bytes)||ref.bytes<500||ref.bytes>1048576||!Number.isFinite(ref.durationMs)||ref.durationMs<800||ref.durationMs>7000||!Number.isFinite(ref.expiresAt)||ref.expiresAt<=now()){
        // A concurrent admission may have already completed and removed its reference.
        const admitted=await replay()
        if(admitted)return admitted
        if(checkRevocation)await checkRevocation({owner,consentId:request.consentId})
        fail('invalid_reference')
      }
      const referenceRequestDigest=references && requestDigest(request)
      syntheticPilot?.assertFixture(owner,ref.sha256,referenceRequestDigest)
      return port.admit({owner,request,fingerprint,ref,policy,at:now(),referenceRequestDigest})
    }
  }
  async function cleanup(id){
    await Promise.all(['reference','output'].map(async kind=>{
      try{
        const intent=await port.authorizeCleanup({id,kind,at:now()});if(!intent)return
        if(kind==='reference'){
          identifier(intent.referenceId)
          if(intent.objectKey!==`tmp/references/${intent.referenceId}`)fail('invalid_reference')
          if(intent.writeId){
            if(!references)fail('storage_unavailable',503)
            await references.cleanup(intent)
          }else await bounded(signal=>media.deleteReference(intent.referenceId,{...intent,jobId:id,signal}),policy.storageTimeoutMs,'storage_timeout')
        }else{
          if(intent.writeId&&intent.objectKey!==`tmp/outputs/${id}/${intent.writeId}`)fail('invalid_request')
          await bounded(signal=>media.deleteOutput(id,{...intent,signal}),policy.storageTimeoutMs,'storage_timeout')
        }
        await port.acknowledgeCleanup({id,kind,intent,at:now()})
      }catch{/* Independent durable retry intent remains. */}
    }))
  }
  async function acknowledgeProvider(id,ack){
    const kind=ack?.evidence?.kind
    if(!terminalAck(ack) || (step6 ? !step6.accepts(id,ack) :
      hosted ? kind!==(syntheticPilot?'synthetic-pilot':'supervised-pilot') :
        ['supervised-pilot','synthetic-pilot',step6Kind].includes(kind)))return false
    return port.complete({id,ack,at:now()})
  }
  async function prepareJob(id){
    identifier(id)
    const job=await port.claim({id,workerId,policy,at:now()})
    if(!job){await cleanup(id);return}
    if(job.action==='reconcile_only'){await reconcile(id);return}
    if(await port.markDispatch({id,executionId:job.executionId,workerId,at:now()}))return job
  }
  async function runJob(id){
    if(lifecycle)fail('shared_dispatch_required',503)
    const job=await prepareJob(id)
    if(job)await executeJob(id,job,request=>provider.generate(request))
  }
  async function executeJob(id,job,generate){
    const controller=new AbortController();controllers.set(id,controller)
    let acknowledged=false
    let heartbeatBusy=false
    const heartbeat=port.heartbeat?setInterval(async()=>{
      if(heartbeatBusy)return;heartbeatBusy=true
      try{await port.heartbeat({id,executionId:job.executionId,workerId,at:now()})}catch{/* Reconciliation remains fenced. */}
      finally{heartbeatBusy=false}
    },10000):null
    heartbeat?.unref()
    try{
      const wav=await bounded(async signal=>{
        const result=await generate({jobId:id,executionId:job.executionId,owner:job.owner,referenceId:job.referenceId,referenceSha256:job.referenceSha256,text:job.text,refText:job.refText,language:'English',model:MODEL,deadline:job.runUntil,signal,
          onProgress:async progress=>{if(progress?.executionId===job.executionId&&progress.disposition==='in_progress'&&port.recordProgress)await port.recordProgress({id,executionId:job.executionId,at:now()})}})
        const bytes=result?.wav instanceof Uint8Array ? Buffer.from(result.wav) : null
        if(!await acknowledgeProvider(id,result?.completion))fail('provider_completion_unverified')
        acknowledged=true
        if(result.completion.disposition==='absent_fenced')fail('generation_stopped')
        if(result.status && result.status!=='succeeded')fail('generation_failed')
        if(result.completion.evidence && (!bytes ||
          result.completion.evidence.resultSha256!==createHash('sha256').update(bytes).digest('hex')))fail('provider_output_unverified')
        if(!ACTIVE.has((await port.get({id})).status))await cleanup(id)
        return bytes
      },job.runUntil-now(),'provider_timeout',controller.signal)
      require('./wav.cjs').inspectWav(wav)
      const outputExpiresAt=now()+policy.outputTtlMs
      const resultSha256=createHash('sha256').update(wav).digest('hex')
      step6?.assertOpen()
      const write=await port.beginWrite({id,policy,at:now(),resultSha256,...(step6 && {deadline:step6.deadline()})})
      await bounded(async signal=>{
        const receipt=await media.putOutput(id,wav,outputExpiresAt,{writeId:write.id,objectKey:write.objectKey,owner:job.owner,resultSha256,signal})
        if(receipt?.writeId!==write.id||receipt.durable!==true||receipt.closed!==true||
          (referenceStorage&&(receipt.sha256!==resultSha256||receipt.objectKey!==write.objectKey||
            receipt.owner!==job.owner)))fail('invalid_storage_receipt')
        if(await port.closeWrite({id,writeId:write.id,at:now()}))await cleanup(id)
      },write.until-now(),'storage_timeout',controller.signal)
      await port.settle({id,status:controller.signal.aborted?'failed':'succeeded',writeId:write.id,outputExpiresAt,at:now(),
        error:controller.signal.aborted?'generation_stopped':undefined,...(step6 && {canCapture:step6.canCapture})})
    }catch(error){
      const code=['provider_timeout','storage_timeout','generation_stopped'].includes(error?.code)?error.code:'generation_failed'
      await port.settle({id,status:'failed',at:now(),error:code})
    }finally{
      if(heartbeat)clearInterval(heartbeat)
      controllers.delete(id)
      if(step6 && !acknowledged){
        const ack=step6.fenced(id,job.executionId)
        if(ack)await port.complete({id,ack,at:now()})
      }
      await cleanup(id)
    }
  }
  async function cancelJob(token,id){
    const owner=await principal(token);identifier(id)
    const result=await port.settle({id,owner,status:'cancelled',at:now(),error:'cancelled'})
    if(result.status==='cancelled'){controllers.get(id)?.abort();await cleanup(id)}
    return result
  }
  async function getJob(token,id){return port.getOwned({owner:await principal(token),id:identifier(id)})}
  async function findJob(token,key){return port.getOwnedByKey({owner:await principal(token),key:identifier(key)})}
  async function balance(token){return port.balance({owner:await principal(token)})}
  async function readOutput(token,id,{signal}={}){
    const owner=await principal(token);identifier(id)
    const target=await port.authorizeOutput({id,owner,at:now()})
    const wav=await bounded(abort=>media.readOutput(id,{...target,owner,signal:abort}),policy.storageTimeoutMs,'storage_timeout',signal)
    require('./wav.cjs').inspectWav(wav)
    await port.authorizeOutput({id,owner,at:now()});if(signal?.aborted)fail('generation_stopped');return wav
  }
  async function grantPurchase(proof,{signal}={}){
    if(typeof verifyPurchase!=='function')fail('purchases_disabled',503)
    const receipt=await bounded(abort=>verifyPurchase(proof,{signal:abort}),policy.paymentVerificationTimeoutMs,'payment_verification_timeout',signal)
    if(port.purchaseContract==='catalog-v1')return port.grantPurchase({receipt,at:now(),signal})
    if(!receipt||!['stripe','microsoft-store'].includes(receipt.provider)||typeof receipt.transactionId!=='string'||!receipt.transactionId||receipt.transactionId.length>200||receipt.status!=='paid'||!Number.isSafeInteger(receipt.credits)||receipt.credits<1)fail('invalid_purchase')
    identifier(receipt.owner);return port.grantPurchase({receipt,at:now(),signal})
  }
  async function reconcile(id){
    const job=await port.get({id});if(!job)return
    if(ACTIVE.has(job.status)&&job.workerLeaseUntil>now())return
    await Promise.all([
      (async()=>{if(job.providerState!=='occupied'||!provider.reconcile)return
        try{
          const ack=await bounded(signal=>provider.reconcile({jobId:id,executionId:job.executionId,cancel:true,signal}),policy.reconciliationTimeoutMs,'provider_timeout')
          if(ack?.disposition==='absent_fenced'&&ack.executionId===job.executionId&&ack.fenced===true&&ack.durable===true){
            if(!await acknowledgeProvider(id,{...ack,terminal:true}))return
            await port.settle({id,status:'failed',error:'generation_stopped',at:now()})
          }else if(await acknowledgeProvider(id,ack)){
            // A recovered terminal execution without a durably closed output
            // cannot be resumed or captured by a replacement worker.
            if(ACTIVE.has(job.status))await port.settle({id,status:'failed',error:'generation_stopped',at:now()})
          }
        }catch{/* Unknown provider state never frees capacity. */}
      })(),
      (async()=>{if(job.writeState!=='pending'||!media.reconcileWrite)return
        try{
          if(ACTIVE.has(job.status))return
          const ack=await bounded(signal=>media.reconcileWrite({jobId:id,owner:job.owner,writeId:job.writeId,objectKey:job.objectKey,signal}),policy.reconciliationTimeoutMs,'storage_timeout')
          if(ack?.writeId===job.writeId&&ack.closed===true&&ack.fenced===true)await port.closeWrite({id,writeId:job.writeId,at:now()})
        }catch{/* Pending write tombstone survives. */}
      })(),
    ])
  }
  async function sweep(){
    const ids=await port.sweep({at:now(),workerId})
    for(const id of ids){controllers.get(id)?.abort();await reconcile(id);await cleanup(id)}
    if(references)await references.sweep()
  }
  // Explicit internal local worker entry point, not an endpoint or timer.
  async function workOnce(){
    if(lifecycle){
      await lifecycle.tick()
      const dispatch=await lifecycle.acquireDispatch()
      if(dispatch){
        try{
          const events=await port.claimDispatchBatch({workerId,at:now(),limit:batchSize})
          const prepared=await Promise.allSettled(events.map(event=>prepareJob(event.jobId)))
          const generate=batchDispatch(provider,lifecycle,dispatch)
          const executed=await Promise.allSettled(prepared.map((result,index)=>
            result.status==='fulfilled' && result.value ? executeJob(events[index].jobId,result.value,generate) : undefined))
          if(port.finishOutbox)await Promise.all(events.map((event,index)=>port.finishOutbox({
            id:event.id,workerId,lease:event.lease,at:now(),
            ok:prepared[index].status==='fulfilled'&&executed[index].status==='fulfilled',
          })))
          if(events.length)return true
        }finally{await lifecycle.releaseDispatch(dispatch)}
      }
    }
    if(!port.claimOutbox)return false
    const event=await port.claimOutbox({workerId,at:now(),maintenanceOnly:!!lifecycle});if(!event)return false
    let ok=false
    try{if(event.kind==='dispatch'&&!lifecycle)await runJob(event.jobId);else{await reconcile(event.jobId);await cleanup(event.jobId)}ok=true}
    finally{await port.finishOutbox({id:event.id,workerId,lease:event.lease,at:now(),ok})}
    return true
  }
  function forVerifiedAccount(accountId) {
    if(step6||hosted||typeof accountId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(accountId))fail('unauthenticated',401)
    const context={}
    verifiedPrincipals.set(context,accountId)
    const bind=operation=>(...args)=>operation(context,...args)
    return Object.freeze({
      createJob:bind(createJob),getJob:bind(getJob),findJob:bind(findJob),cancelJob:bind(cancelJob),
      readOutput:bind(readOutput),balance:bind(balance),
      ...(port.recordConsent && port.revokeConsent && {
        recordConsent(input){
          const version=input?.consentVersion
          if(input?.speakerAttestation!==true || typeof version!=='string' ||
            !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(version))fail('invalid_request')
          return port.recordConsent({owner:accountId,version})
        },
        revokeConsent: consentId=>port.revokeConsent({owner:accountId,consentId:identifier(consentId)}),
      }),
      ...(unavailable && {
        requestCapacity:()=>fail('capacity_unavailable',503),
        capacityStatus:()=>fail('capacity_unavailable',503),
      }),
      ...(references && {authorizeReference:bind(references.authorizeReference),stageReference:bind(references.stageReference),
        releaseUnclaimed:bind(references.releaseUnclaimed)}),
      ...(port.requestAccountDeletion && {requestAccountDeletion:()=>port.requestAccountDeletion({owner:accountId,at:now()})}),
    })
  }
  return Object.freeze({createJob,getJob,findJob,cancelJob,readOutput,balance,grantPurchase,runJob,sweep,workOnce,forVerifiedAccount,
    ...(step6 && {
      async requestCapacity(token){await principal(token);return step6.status()},
      async capacityStatus(token){await principal(token);return step6.status()},
      async findStep6Job(token,key){return port.findStep6Job({owner:await principal(token),key:identifier(key)})},
      step6Capture: id => port.step6Capture(identifier(id)),
      async failStep6Job(id){
        const result=await port.settle({id,status:'failed',at:now(),error:'generation_stopped'})
        controllers.get(id)?.abort()
        await cleanup(id)
        return result
      },
    }),
    ...(lifecycle && {
      async requestCapacity(token){
        const owner=await principal(token)
        if((await port.balance({owner})).available<policy.creditsPerJob)fail('insufficient_credits',402)
        return lifecycle.request()
      },
      async capacityStatus(token){await principal(token);return lifecycle.status()},
      reconcileCapacity: lifecycle.tick,
      emergencyStop: lifecycle.emergencyStop,
    }),
    ...(references && {authorizeReference:references.authorizeReference,stageReference:references.stageReference,
      releaseUnclaimed:references.releaseUnclaimed,readReferenceForExecution:references.readReferenceForExecution})})
}
module.exports={createCloudService,CloudError,MODEL,DEFAULT_POLICY}
