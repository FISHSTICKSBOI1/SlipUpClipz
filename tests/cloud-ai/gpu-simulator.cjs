'use strict'
// Deterministic synthetic worker state machine. NO networking or real inference.
// Registry survives simulated transport restarts only; it is not durable storage.
const { randomUUID }=require('node:crypto')
const { PROFILE,PROFILE_DIGEST,digest }=require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const { PROTOCOL,seal,open,base64,error }=require('../../netlify/lib/cloud-ai/provider/protocol.cjs')
const { inspectWav }=require('../../netlify/lib/cloud-ai/wav.cjs')
const { wav,deferred }=require('./fixtures.cjs')
function createGpuSimulator({key,now=Date.now,maxRunning=1,maxQueued=4,maxExecutions=256,maxFrames=10000,resultTtlMs=900000}={}){
  if(!Buffer.isBuffer(key)||key.length!==32)throw error()
  for(const n of [maxRunning,maxQueued,maxExecutions,maxFrames,resultTtlMs])if(!Number.isSafeInteger(n)||n<1)throw error()
  const credential=Buffer.from(key),executions=new Map(),jobIds=new Map(),frames=new Map(),plans=[],faults=new Map()
  const counts={submissions:0,starts:0,peakRunning:0,requests:0}
  let trusted=true,online=true
  const active=e=>['queued','running'].includes(e.state)
  const running=()=>[...executions.values()].filter(e=>e.state==='running').length
  function terminal(e,state){
    if(!active(e))return
    e.state=state;e.receiptId=randomUUID();e.finishedAt=now()
    if(state==='succeeded')e.result=e.plan.invalidWav?Buffer.from('invalid'):wav()
    if(e.reference)e.reference.fill(0)
    delete e.reference;delete e.text;delete e.refText
  }
  function pump(){
    for(const e of executions.values())if(e.state==='queued'&&running()<maxRunning){
      e.state='running';counts.starts++;counts.peakRunning=Math.max(counts.peakRunning,running())
    }
  }
  function tick(e){
    if(active(e)&&e.deadline<=now()){terminal(e,'failed');pump();return}
    pump()
    if(e.state==='running'&&e.plan.auto!==false){
      e.polls++
      if(e.polls>=(e.plan.polls||1)){terminal(e,e.plan.fail?'failed':'succeeded');pump()}
    }
  }
  function status(e){
    if(!e)return {state:'unknown'}
    if(e.result&&now()>=e.finishedAt+resultTtlMs){e.result.fill(0);delete e.result}
    return {state:e.state,profileDigest:PROFILE_DIGEST,
      ...(active(e)?{}:{terminal:true,permanentFence:true,registry:'simulation-durable',receiptId:e.receiptId}),
      ...(e.result?{resultSha256:digest(e.result)}:{})}
  }
  function fenceMissing(r){
    if(executions.size>=maxExecutions)return {state:'unknown'}
    const e={jobId:r.jobId,executionId:r.executionId,state:'absent_fenced',receiptId:randomUUID(),finishedAt:now()}
    executions.set(r.executionId,e);return status(e)
  }
  function handle(r){
    const p=r.payload,e=executions.get(r.executionId)
    if(e&&e.jobId!==r.jobId)return {state:'unknown'}
    if(!trusted)return {state:'unknown'}
    if(r.operation==='submit'){
      counts.submissions++
      if(p?.submissionKey!==r.executionId||p.profileDigest!==PROFILE_DIGEST||JSON.stringify(p.profile)!==JSON.stringify(PROFILE)||
        typeof p.text!=='string'||!p.text.trim()||p.text.length>500||typeof p.refText!=='string'||!p.refText.trim()||p.refText.length>300||
        !Number.isSafeInteger(p.deadline)||p.deadline<=now()||p.deadline>now()+300000)throw error()
      const fingerprint=digest(JSON.stringify(p))
      if(e){if(e.state==='absent_fenced')return status(e);if(e.fingerprint!==fingerprint)return {state:'unknown'};return status(e)}
      if(jobIds.has(r.jobId)||executions.size>=maxExecutions)return {state:'unknown'}
      if([...executions.values()].filter(active).length>=maxRunning+maxQueued)return fenceMissing(r)
      const reference=base64(p.reference,1024*1024);inspectWav(reference,{reference:true})
      if(digest(reference)!==p.referenceSha256)throw error()
      const created={jobId:r.jobId,executionId:r.executionId,state:'queued',fingerprint,reference,
        text:p.text,refText:p.refText,deadline:p.deadline,plan:plans.shift()||{},polls:0}
      executions.set(r.executionId,created);jobIds.set(r.jobId,r.executionId);pump();return status(created)
    }
    if(r.operation==='status'){if(e)tick(e);return status(e)}
    if(r.operation==='cancel'){
      if(!e)return fenceMissing(r)
      if(active(e)&&e.plan.cancel!=='defer'){terminal(e,'cancelled');pump()}
      return status(e)
    }
    if(r.operation==='result'){
      status(e)
      if(!e||e.state!=='succeeded'||!e.result||p.receiptId!==e.receiptId)throw error('result_unavailable')
      const bytes=e.plan.corruptResult?Buffer.from('corrupt'):e.result
      return {receiptId:e.receiptId,wav:bytes.toString('base64'),sha256:digest(e.result)}
    }
    throw error()
  }
  const transport=Object.freeze({kind:'in-process-simulation',async exchange(frame){
    // Intentionally can ignore cancellation to test late network continuations.
    if(!online)throw error('synthetic_network_failure')
    const r=open(credential,'request',frame)
    if(r.protocol!==PROTOCOL||!['submit','status','cancel','result'].includes(r.operation)||
      !/^[a-f0-9-]{36}$/.test(r.requestId)||!/^[a-f0-9-]{36}$/.test(r.jobId)||!/^[a-f0-9-]{36}$/.test(r.executionId)||r.jobId===r.executionId||
      !Number.isSafeInteger(r.expiresAt)||r.expiresAt<=now()||r.expiresAt>now()+30000)throw error()
    for(const [id,until] of frames)if(until<=now())frames.delete(id)
    if(frames.has(r.requestId)||frames.size>=maxFrames)throw error('synthetic_replay_or_capacity')
    frames.set(r.requestId,r.expiresAt);counts.requests++
    const fault=faults.get(r.operation)?.shift()
    if(fault==='network-before')throw error('synthetic_network_failure')
    if(fault==='timeout')return new Promise(()=>{})
    if(fault?.before)await fault.before.promise
    if(r.expiresAt<=now())throw error('synthetic_expired_request')
    let payload=handle(r)
    if(fault==='network-after')throw error('synthetic_network_failure')
    if(fault?.after)await fault.after.promise
    if(fault==='non-durable')payload={...payload,registry:'volatile'}
    if(fault==='wrong-profile')payload={...payload,profileDigest:'0'.repeat(64)}
    if(fault==='bare-not-found')payload={state:'not_found'}
    const response={protocol:PROTOCOL,requestId:r.requestId,operation:r.operation,jobId:r.jobId,
      executionId:fault==='wrong-identity'?randomUUID():r.executionId,expiresAt:r.expiresAt,payload}
    const encrypted=seal(credential,'response',response)
    if(fault==='corrupt-frame')encrypted.tag=Buffer.alloc(16).toString('base64')
    return encrypted
  }})
  return Object.freeze({transport,
    plan:plan=>plans.push({...plan}),
    fault(operation,fault){if(!faults.has(operation))faults.set(operation,[]);faults.get(operation).push(fault)},
    hold(operation,when='before'){
      const gate=deferred();this.fault(operation,{[when]:gate});return ()=>gate.resolve()
    },
    advance(executionId,state='succeeded'){
      const e=executions.get(executionId)
      if(!e||!active(e)||!['succeeded','failed','cancelled'].includes(state))return false
      // Queued executions cannot finish without ever entering a GPU slot.
      if(e.state!=='running')return false
      terminal(e,state);pump();return true
    },
    readReference(executionId){const e=executions.get(executionId);return e?.reference?Buffer.from(e.reference):null},
    restart({registryAvailable=true}={}){online=true;trusted=registryAvailable},
    outage(){online=false},
    summary(){return {...counts,running:running(),queued:[...executions.values()].filter(e=>e.state==='queued').length,
      executions:executions.size,privateReferences:[...executions.values()].filter(e=>e.reference).length}},
  })
}
module.exports={createGpuSimulator}
