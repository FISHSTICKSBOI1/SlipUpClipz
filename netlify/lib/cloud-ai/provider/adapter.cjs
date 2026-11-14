'use strict'
const { randomUUID }=require('node:crypto')
const { inspectWav }=require('../wav.cjs')
const { PROFILE, PROFILE_DIGEST, digest }=require('./profile.cjs')
const { PROTOCOL, seal, open, base64, bounded, error }=require('./protocol.cjs')
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v)
const ident=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v)

function createGpuAdapter({ transport, key, readReference, now=Date.now,
  requestTimeoutMs=5000, pollIntervalMs=100, maxPolls=2000, maxInFlight=4 }={}) {
  if(transport?.kind!=='in-process-simulation'||typeof transport.exchange!=='function'||typeof readReference!=='function'||
    !Buffer.isBuffer(key)||key.length!==32)throw error('provider_configuration_invalid')
  for(const n of [requestTimeoutMs,pollIntervalMs,maxPolls,maxInFlight])if(!Number.isSafeInteger(n)||n<1)throw error('provider_configuration_invalid')
  if(requestTimeoutMs>30000||pollIntervalMs>5000||maxPolls>10000||maxInFlight>32)throw error('provider_configuration_invalid')
  const credential=Buffer.from(key)
  let inFlight=0,activeRequests=0
  function identity(r){if(!uuid(r?.jobId)||!uuid(r?.executionId)||r.jobId===r.executionId)throw error('invalid_provider_identity')}
  async function exchange(operation,r,payload={},signal,deadline=now()+requestTimeoutMs){
    identity(r)
    if(activeRequests>=maxInFlight*2)throw error('provider_capacity_exhausted')
    const requestId=randomUUID(),expiresAt=Math.min(deadline,now()+requestTimeoutMs)
    const message={protocol:PROTOCOL,requestId,operation,jobId:r.jobId,executionId:r.executionId,expiresAt,payload}
    let response
    activeRequests++
    try {
      response=await bounded(async abort=>open(credential,'response',await transport.exchange(seal(credential,'request',message),{signal:abort})),expiresAt-now(),signal)
    }catch(e){throw error(['provider_timeout','generation_stopped','provider_authentication_failed'].includes(e?.code)?e.code:'provider_unavailable')}
    finally{activeRequests--}
    if(response?.requestId!==requestId||response.operation!==operation||response.jobId!==r.jobId||response.executionId!==r.executionId||
      response.protocol!==PROTOCOL||response.expiresAt!==expiresAt)throw error()
    if(expiresAt<=now())throw error('provider_timeout')
    return response.payload
  }
  function completion(r,status){
    if(!['succeeded','failed','cancelled','absent_fenced'].includes(status?.state)||status.profileDigest!==PROFILE_DIGEST||
      status.terminal!==true||status.permanentFence!==true||status.registry!=='simulation-durable'||!uuid(status.receiptId)||
      (status.state==='succeeded'&&(typeof status.resultSha256!=='string'||!/^[a-f0-9]{64}$/.test(status.resultSha256))))return null
    return {executionId:r.executionId,terminal:true,fenced:true,durable:true,
      disposition:status.state==='absent_fenced'?'absent_fenced':'terminal',
      evidence:{kind:'simulation',protocol:PROTOCOL,receiptId:status.receiptId,
        profileDigest:PROFILE_DIGEST,sha256:digest(JSON.stringify(status)),
        ...(status.state==='succeeded'&&{resultSha256:status.resultSha256})}}
  }
  async function poll(r,{signal,deadline}={}) { return exchange('status',r,{},signal,deadline) }
  async function generate(r){
    identity(r)
    if(inFlight>=maxInFlight)throw error('provider_capacity_exhausted')
    if(!ident(r.owner)||!ident(r.referenceId)||!/^[a-f0-9]{64}$/.test(r.referenceSha256)||
      typeof r.text!=='string'||!r.text.trim()||r.text.length>500||typeof r.refText!=='string'||!r.refText.trim()||r.refText.length>300||
      r.language!=='English'||r.model?.id!==PROFILE.model||r.model.temperature!==1.05||r.model.subtalker_temperature!==1.05||
      !Number.isSafeInteger(r.deadline)||r.deadline<=now()||r.deadline-now()>300000)throw error('invalid_provider_request')
    inFlight++
    try {
      const reference=await bounded(signal=>readReference({owner:r.owner,jobId:r.jobId,referenceId:r.referenceId,executionId:r.executionId,sha256:r.referenceSha256,signal}),Math.min(requestTimeoutMs,r.deadline-now()),r.signal)
      inspectWav(reference,{reference:true})
      if(digest(reference)!==r.referenceSha256)throw error('invalid_reference')
      // One submission only. Lost replies are recovered by discovery/cancellation,
      // never by automatically retrying generate or rotating execution identifiers.
      let status=await exchange('submit',r,{submissionKey:r.executionId,profile:PROFILE,profileDigest:PROFILE_DIGEST,
        text:r.text,refText:r.refText,referenceSha256:r.referenceSha256,reference:Buffer.from(reference).toString('base64'),deadline:r.deadline},r.signal,r.deadline)
      let reported=false
      for(let polls=0;polls<=maxPolls;polls++){
        const ack=completion(r,status)
        if(ack){
          if(status.state!=='succeeded')return {completion:ack,wav:null}
          try{
            const result=await exchange('result',r,{receiptId:status.receiptId},r.signal,r.deadline)
            const bytes=base64(result?.wav,12*1024*1024)
            if(result.receiptId!==status.receiptId||result.sha256!==digest(bytes)||status.resultSha256!==result.sha256)throw error()
            return {completion:ack,wav:bytes}
          }catch{
            // A result download outage must not erase independent execution proof.
            return {completion:ack,wav:null}
          }
        }
        if(!['queued','running'].includes(status?.state)||status.profileDigest!==PROFILE_DIGEST)throw error()
        if(!reported&&r.onProgress){
          await bounded(()=>r.onProgress({executionId:r.executionId,disposition:'in_progress'}),Math.min(requestTimeoutMs,r.deadline-now()),r.signal)
          reported=true
        }
        if(polls===maxPolls)throw error('provider_timeout')
        await bounded(signal=>new Promise((resolve,reject)=>{
          const abort=()=>{clearTimeout(timer);reject(error('generation_stopped'))}
          const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},pollIntervalMs)
          signal.addEventListener('abort',abort,{once:true})
        }),Math.min(requestTimeoutMs,r.deadline-now()),r.signal)
        status=await poll(r,{signal:r.signal,deadline:r.deadline})
      }
    }catch(e){throw error(['provider_timeout','generation_stopped','invalid_reference','provider_capacity_exhausted'].includes(e?.code)?e.code:'provider_unavailable')}
    finally{inFlight--}
  }
  async function reconcile(r){
    try{
      const status=await exchange(r.cancel?'cancel':'status',r,{},r.signal)
      return completion(r,status)||{executionId:r.executionId,disposition:['queued','running'].includes(status?.state)?'in_progress':'unknown'}
    }catch{return {executionId:r?.executionId,disposition:'unknown'}}
  }
  return Object.freeze({generate,reconcile,poll,cancel:r=>reconcile({...r,cancel:true}),
    capabilities:Object.freeze({simulationOnly:true,automaticResubmission:false,profileDigest:PROFILE_DIGEST})})
}
module.exports={createGpuAdapter}
