'use strict'
const { randomUUID }=require('node:crypto')
const { digest,PROFILE_DIGEST,PROFILE }=require('./profile.cjs')
const { error,seal,open,bounded }=require('./protocol.cjs')
const { inspectWav }=require('../wav.cjs')
// Synthetic media vault only. Encrypted at rest in this process, not a production
// object store. Restart loses bytes; durable cleanup intent remains in PostgreSQL.
function createSyntheticVault({key,now=Date.now,maxObjects=32}) {
  if(!Buffer.isBuffer(key)||key.length!==32||!Number.isSafeInteger(maxObjects)||maxObjects<1||maxObjects>128)throw error('controller_configuration')
  const credential=Buffer.from(key),objects=new Map(),closed=new Set()
  return Object.freeze({
    put(identity,bytes,expiresAt){
      inspectWav(bytes,{reference:true})
      if(!Number.isSafeInteger(expiresAt)||expiresAt<=now()||expiresAt>now()+900000||objects.has(identity.executionId)||closed.has(identity.executionId)||objects.size+closed.size>=maxObjects)throw error('media_rejected')
      objects.set(identity.executionId,seal(credential,'request',{...identity,bytes:bytes.toString('base64'),expiresAt}))
    },
    read(identity){
      const frame=objects.get(identity.executionId);if(!frame)throw error('media_unavailable')
      const value=open(credential,'request',frame)
      if(value.jobId!==identity.jobId||value.owner!==identity.owner||value.expiresAt<=now())throw error('media_unavailable')
      return Buffer.from(value.bytes,'base64')
    },
    async cleanup(identity,readStatus){
      const s=await readStatus()
      if(s.executionId!==identity.executionId||s.jobId!==identity.jobId||s.terminal!==true||s.durable!==true||s.fenced!==true)return false
      const frame=objects.get(identity.executionId)
      if(frame){const v=open(credential,'request',frame);if(v.owner!==identity.owner||v.jobId!==identity.jobId)throw error('media_owner_mismatch')}
      if(!objects.has(identity.executionId)&&!closed.has(identity.executionId)&&objects.size+closed.size>=maxObjects)throw error('media_rejected')
      closed.add(identity.executionId);objects.delete(identity.executionId);return true
    },
    async retryCleanup(readStatus){
      for(const [executionId,frame] of objects){
        const v=open(credential,'request',frame)
        try { await this.cleanup({executionId,jobId:v.jobId,owner:v.owner},()=>readStatus({executionId,jobId:v.jobId})) } catch { /* retain independent retry intent */ }
      }
    },
    size:()=>objects.size,
  })
}
function createSimulatedWorker({channel,vault,generateSynthetic,workerId=randomUUID()}) {
  // Every invocation must obtain a distinct durable start; never auto-resume a
  // running execution after restart. Lost termination replies require discovery.
  return Object.freeze({async run(identity){
    const claimed=await channel('claim',identity,{workerId})
    if(claimed.state!=='authorized'||claimed.owner!==workerId)throw error('controller_not_claimed')
    const token={workerId,epoch:claimed.epoch}
    await channel('start',identity,token)
    // No timeout race here: pending generation retains ownership and media.
    let bytes,state='succeeded'
    try { bytes=await generateSynthetic(vault.read(identity));inspectWav(bytes) }
    catch { state='failed' }
    const receipt=await channel('finish',identity,{...token,state,simulatedStopped:true,resultHash:bytes&&digest(bytes)})
    await vault.cleanup(identity,()=>channel('status',identity,{workerId}))
    return {receipt,wav:receipt.state==='succeeded'?bytes:null}
  }})
}
// Bridge into the existing credit service; receipts remain explicitly simulated.
function createControlledSimulationProvider({client,worker,vault,readReference,now=Date.now}) {
  const ack=s=>s?.terminal===true&&s.durable===true&&s.fenced===true&&s.profileDigest===PROFILE_DIGEST ?
    {executionId:s.executionId,terminal:true,fenced:true,durable:true,disposition:s.state==='absent_fenced'?'absent_fenced':'terminal',
      evidence:{kind:'simulation',protocol:'slipup-gpu-simulation-v1',receiptId:s.receiptId,profileDigest:PROFILE_DIGEST,sha256:digest(JSON.stringify(s)),
        ...(s.state==='succeeded'&&{resultSha256:s.resultHash})}}:null
  return Object.freeze({
    async generate(r){
      if(r.model?.id!==PROFILE.model||r.model.temperature!==1.05||r.model.subtalker_temperature!==1.05||r.language!=='English')throw error('controller_invalid_profile')
      const identity={jobId:r.jobId,executionId:r.executionId,owner:r.owner}
      const reference=await bounded(signal=>readReference({...r,signal}),5000,r.signal)
      if(digest(reference)!==r.referenceSha256)throw error('invalid_reference')
      await client('submit',identity,{profileDigest:PROFILE_DIGEST,fingerprint:digest(JSON.stringify([r.owner,r.referenceSha256,r.text,r.refText]))})
      try {
        vault.put(identity,reference,now()+900000)
        const result=await worker.run({ ...r, ...identity })
        if(result.wav&&digest(result.wav)!==result.receipt.resultHash)throw error('controller_invalid_receipt')
        return {completion:ack(result.receipt),wav:result.wav}
      } finally { await vault.cleanup(identity,()=>client('status',identity)).catch(()=>{}) }
    },
    async reconcile(r){try{const s=await client(r.cancel?'cancel':'status',{jobId:r.jobId,executionId:r.executionId});await vault.retryCleanup(i=>client('status',i));return ack(s)||{executionId:r.executionId,disposition:'unknown'}}catch{return {executionId:r.executionId,disposition:'unknown'}}},
  })
}
module.exports={createSyntheticVault,createSimulatedWorker,createControlledSimulationProvider}
