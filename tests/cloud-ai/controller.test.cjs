'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomBytes,randomUUID}=require('node:crypto')
const {transition,createController,createChannel}=require('../../netlify/lib/cloud-ai/provider/controller.cjs')
const {PROFILE_DIGEST,digest}=require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const {seal}=require('../../netlify/lib/cloud-ai/provider/protocol.cjs')
const {createSyntheticVault,createSimulatedWorker,createControlledSimulationProvider}=require('../../netlify/lib/cloud-ai/provider/simulation-worker.cjs')
const {createWorkerSupervisor}=require('../../netlify/lib/cloud-ai/provider/supervisor.cjs')
const {wav,deferred,fixture}=require('./fixtures.cjs')
const {createCloudService}=require('../../netlify/lib/cloud-ai/service.cjs')
function setup(){
  let clock=Date.now(),online=true
  const rows=new Map(),seen=new Set(),clientKey=randomBytes(32),workerKey=randomBytes(32),now=()=>clock
  const repository={async apply(r){
    if(!online)throw Error('offline')
    if(seen.has(r.requestId))throw Error('replay')
    seen.add(r.requestId)
    const result=transition(rows.get(r.executionId),r,[...rows.values()].filter(x=>['authorized','running'].includes(x.state)).length,1)
    if(result.row)rows.set(r.executionId,result.row);return result.reply
  }}
  const controller=(overrides={workerKey})=>createController({repository,clientKey,now,...overrides})
  const channel=(role='client',c=controller())=>createChannel({controller:c,key:role==='client'?clientKey:workerKey,role,now})
  const id=()=>({jobId:randomUUID(),executionId:randomUUID(),owner:'synthetic'})
  const submit=(c,i)=>c('submit',i,{profileDigest:PROFILE_DIGEST,fingerprint:digest('synthetic')})
  return {rows,controller,channel,id,submit,clientKey,now,advance:n=>clock+=n,offline:()=>online=false,online:()=>online=true}
}
test('controller restart retains terminal fence; delayed and duplicate submissions cannot execute',async()=>{
  const f=setup(),i=f.id(),c=f.channel()
  const fence=await c('cancel',i)
  assert.equal(fence.state,'absent_fenced')
  assert.equal((await f.channel()('cancel',i)).receiptId,fence.receiptId)
  await assert.rejects(f.submit(f.channel(),i))
  assert.equal((await f.channel()('status',i)).state,'absent_fenced')
})
test('expired epochs, stale responses, partitions and worker restart never free occupancy',async()=>{
  const f=setup(),c=f.channel(),w=f.channel('worker'),i=f.id(),j=f.id(),workerId=randomUUID()
  await f.submit(c,i);await f.submit(c,j)
  const lease=await w('claim',i,{workerId})
  f.advance(5001)
  await assert.rejects(w('start',i,{workerId,epoch:lease.epoch}))
  await assert.rejects(w('claim',j,{workerId}))
  await c('cancel',i)
  const b=await w('claim',j,{workerId});await w('start',j,{workerId,epoch:b.epoch})
  await c('cancel',j);f.advance(100000)
  assert.equal((await f.channel()('status',j)).state,'running')
  await assert.rejects(w('finish',j,{workerId,epoch:randomUUID(),state:'failed',simulatedStopped:true}))
  f.offline();await assert.rejects(w('start',j,{workerId,epoch:b.epoch}));f.online()
  const done=await w('finish',j,{workerId,epoch:b.epoch,state:'succeeded',resultHash:digest(wav()),simulatedStopped:true})
  assert.equal(done.state,'cancelled');assert.equal(done.resultHash,null)
  await assert.rejects(w('finish',j,{workerId,epoch:b.epoch,state:'failed',simulatedStopped:true}))
})
test('separate worker authentication, encrypted frames, tampering and replay rejection',async()=>{
  const f=setup(),i=f.id(),c=f.controller()
  const frame=seal(f.clientKey,'request',{requestId:randomUUID(),operation:'status',...i,payload:{},expiresAt:f.now()+1000})
  await c.exchange('client',frame);await assert.rejects(c.exchange('client',frame))
  await assert.rejects(c.exchange('worker',frame))
  await assert.rejects(c.exchange('client',{...frame,tag:Buffer.alloc(16).toString('base64')}))
  await assert.rejects(f.channel()('finish',i,{workerId:randomUUID()}))
})
test('transport-authenticated workers cannot impersonate the owner of an occupied execution',async()=>{
  const f=setup(), job=f.id()
  const first={id:randomUUID(),key:randomBytes(32),expiresAt:f.now()+10000}
  const second={id:randomUUID(),key:randomBytes(32),expiresAt:f.now()+10000}
  const controller=f.controller({authenticateWorker:async peer=>({first,second})[peer]})
  const exchange=(peer,worker,operation,payload={},expiresAt=f.now()+1000)=>controller.exchange('worker',
    seal(worker.key,'request',{...job,requestId:randomUUID(),operation,expiresAt,
      workerPrincipal:first.id,payload:{workerId:worker.id,...payload}}),peer)
  await f.submit(f.channel('client',controller),job)
  await assert.rejects(exchange('second',second,'claim',{workerId:first.id}),{code:'controller_authentication'})
  await assert.rejects(exchange('first',first,'claim',{},first.expiresAt+1),{code:'controller_authentication'})
  await exchange('first',first,'claim')
  const {epoch}=f.rows.get(job.executionId)
  await exchange('first',first,'start',{epoch})
  await assert.rejects(exchange('second',second,'status'),{code:'controller_authentication'})
  await assert.rejects(exchange('second',second,'finish',{epoch,state:'failed',simulatedStopped:true}),
    {code:'controller_authentication'})
  f.advance(10001)
  await assert.rejects(exchange('first',first,'finish',{epoch,state:'failed',simulatedStopped:true}),
    {code:'controller_authentication'})
  assert.equal(f.rows.get(job.executionId).state,'running')
  first.expiresAt=f.now()+10000
  await exchange('first',first,'finish',{epoch,state:'succeeded',simulatedStopped:true,resultHash:digest(wav())})
  assert.equal(f.rows.get(job.executionId).state,'succeeded')
})

test('authenticated worker cannot finish without independent, exact termination evidence',async()=>{
  const f=setup(), job=f.id(), id=randomUUID(), key=randomBytes(32)
  const receiptId=randomUUID()
  let evidence
  const controller=f.controller({authenticateWorker:async()=>({id,key,expiresAt:f.now()+30000}),
    verifyTermination:async binding=>JSON.stringify(binding)===JSON.stringify(evidence)&&{receiptId}})
  const c=f.channel('client',controller)
  const w=createChannel({controller,key,role:'worker',now:f.now})
  await f.submit(c,job)
  const {epoch}=await w('claim',job,{workerId:id})
  await w('start',job,{workerId:id,epoch})
  const payload={workerId:id,epoch,state:'succeeded',resultHash:digest(wav()),simulatedStopped:true,
    terminationReceiptId:randomUUID()}
  await assert.rejects(w('finish',job,payload),{code:'controller_termination_unverified'})
  evidence={jobId:job.jobId,executionId:job.executionId,workerId:id,epoch,
    state:'succeeded',resultHash:digest(wav())}
  await assert.rejects(w('finish',job,{...payload,resultHash:'a'.repeat(64)}),{code:'controller_termination_unverified'})
  assert.equal((await c('status',job)).state,'running')
  const attempts=await Promise.allSettled([w('finish',job,payload),w('finish',job,payload)])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  const finished=await c('status',job)
  assert.equal(finished.resultHash,payload.resultHash)
  assert.equal(finished.receiptId,receiptId)
})
test('single-slot concurrent claims, incorrect receipt and out-of-order start are rejected',async()=>{
  const f=setup(),c=f.channel(),w=f.channel('worker'),a=f.id(),b=f.id(),workerId=randomUUID()
  await f.submit(c,a);await f.submit(c,b)
  const results=await Promise.allSettled([w('claim',a,{workerId}),w('claim',b,{workerId})])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const lease=results[0].value
  await assert.rejects(w('finish',a,{workerId,epoch:lease.epoch,state:'failed',simulatedStopped:true}))
  await w('start',a,{workerId,epoch:lease.epoch})
  await assert.rejects(w('start',a,{workerId,epoch:lease.epoch}))
  await assert.rejects(w('finish',a,{workerId,epoch:lease.epoch,state:'succeeded',resultHash:'bad',simulatedStopped:true}))
  await assert.rejects(w('finish',a,{workerId,epoch:lease.epoch,state:'succeeded',resultHash:[digest(wav())],simulatedStopped:true}))
})
test('cancel during generation preserves synthetic reference until stopped; vault ownership and expiry fail closed',async()=>{
  const f=setup(),c=f.channel(),i=f.id(),vault=createSyntheticVault({key:randomBytes(32),now:f.now}),gate=deferred()
  await f.submit(c,i);vault.put(i,wav(),f.now()+10000)
  const worker=createSimulatedWorker({channel:f.channel('worker'),vault,generateSynthetic:async bytes=>{await gate.promise;assert.deepEqual(bytes,wav());assert.deepEqual(vault.read(i),wav());return wav()}})
  const run=worker.run(i)
  for(let n=0;n<20&&f.rows.get(i.executionId).state!=='running';n++)await new Promise(r=>setImmediate(r))
  await c('cancel',i)
  assert.equal(await vault.cleanup(i,()=>c('status',i)),false)
  assert.throws(()=>vault.read({...i,owner:'foreign'}))
  gate.resolve();assert.equal((await run).receipt.state,'cancelled');assert.equal(vault.size(),0)
  const j=f.id();vault.put(j,wav(),f.now()+1);f.advance(2);assert.throws(()=>vault.read(j));assert.equal(vault.size(),1)
})
test('controller bridge preserves one credit settlement for duplicate jobs and successful results',async()=>{
  const f=setup(),client=f.channel(),vault=createSyntheticVault({key:randomBytes(32)}),base=await fixture()
  const worker=createSimulatedWorker({channel:f.channel('worker'),vault,generateSynthetic:async()=>wav()})
  const provider=createControlledSimulationProvider({client,worker,vault,readReference:async()=>wav()})
  const service=createCloudService({...base.dependencies,provider})
  await base.purchase();const request=await base.request()
  const jobs=await Promise.all([service.createJob('alice-token',request),service.createJob('alice-token',request)])
  assert.equal(jobs[0].id,jobs[1].id)
  await Promise.all(jobs.map(j=>service.runJob(j.id)))
  assert.equal((await service.getJob('alice-token',jobs[0].id)).status,'succeeded')
  assert.equal(base.repository.snapshot().ledger.filter(l=>l.kind==='capture').length,1)
  assert.equal(f.rows.size,1)
})
test('lost finish acknowledgement recovers terminal receipt without rerunning worker; cleanup retries',async()=>{
  const f=setup(),i=f.id(),client=f.channel(),vault=createSyntheticVault({key:randomBytes(32)}),normal=f.channel('worker')
  await f.submit(client,i);vault.put(i,wav(),Date.now()+60000)
  let starts=0
  const worker=createSimulatedWorker({channel:async(...args)=>{const result=await normal(...args);if(args[0]==='finish')throw Error('lost response');return result},vault,generateSynthetic:async()=>{starts++;return wav()}})
  await assert.rejects(worker.run(i));assert.equal(vault.size(),1)
  const recovered=await f.channel()('status',i);assert.equal(recovered.state,'succeeded')
  await vault.retryCleanup(async()=>{throw Error('storage partition')});assert.equal(vault.size(),1)
  await vault.retryCleanup(id=>client('status',id));assert.equal(vault.size(),0)
  assert.throws(()=>vault.put(i,wav(),Date.now()+60000),'late write after cleanup must be fenced')
  await assert.rejects(createSimulatedWorker({channel:normal,vault,generateSynthetic:async()=>{starts++;return wav()}}).run(i))
  assert.equal(starts,1)
})

function supervisedFixture({drop, runtime: overrides={}, timeout, readReference}={}) {
  const f=setup(), workerId=randomUUID(), key=randomBytes(32)
  const controller=f.controller({authenticateWorker:async peer=>peer===workerId &&
    {id:workerId,key,expiresAt:f.now()+30000}})
  const client=f.channel('client',controller)
  const workerChannel=createChannel({controller:{exchange:(role,frame)=>controller.exchange(role,frame,workerId)},
    key,role:'worker',now:f.now})
  let launches=0
  const runtime={
    async run(){launches++;return wav()},
    async stopAndFence({jobId,executionId,workerId,epoch}){
      return {jobId,executionId,workerId,epoch,exited:true,fenced:true}
    }, ...overrides,
  }
  const make=(channel=workerChannel, read=readReference||(()=>wav()), now=f.now)=>createWorkerSupervisor({
    channel,workerId,runtime,readReference:read,now,operationMs:timeout,
  })
  const channel=async(operation,...args)=>{
    const result=await workerChannel(operation,...args)
    if(operation===drop)throw Error('lost acknowledgement')
    return result
  }
  const assignment=()=>({...f.id(),deadline:f.now()+2000,referenceSha256:digest(wav()),text:'Test',refText:'Sample',
    language:'English',model:require('../../netlify/lib/cloud-ai/service.cjs').MODEL})
  const submit=job=>client('submit',job,{profileDigest:PROFILE_DIGEST,
    fingerprint:digest(JSON.stringify([job.owner,job.referenceSha256,job.text,job.refText]))})
  return {f,client,make,channel,assignment,submit,launches:()=>launches}
}

test('supervisor recovers a committed finish and the existing service captures only after durable storage',async()=>{
  const s=supervisedFixture({drop:'finish'}), base=await fixture()
  const vault=createSyntheticVault({key:randomBytes(32)})
  const worker=s.make(s.channel,identity=>vault.read(identity),base.now)
  const provider=createControlledSimulationProvider({client:s.client,worker,vault,readReference:async()=>wav()})
  const original=base.media.putOutput
  base.media.putOutput=async(...args)=>{
    assert.equal(base.repository.snapshot().ledger.filter(row=>row.kind==='capture').length,0)
    return original(...args)
  }
  const service=createCloudService({...base.dependencies,provider})
  await base.purchase()
  const input=await base.request()
  const job=await service.createJob('alice-token',input)
  await service.runJob(job.id)
  await service.runJob(job.id)
  assert.deepEqual(await service.readOutput('alice-token',job.id),wav())
  assert.equal(base.repository.snapshot().ledger.filter(row=>row.kind==='capture').length,1)
  assert.equal(s.launches(),1)
})

test('lost start acknowledgement cannot launch a process and recovery only finishes after a fence',async()=>{
  let fence=false
  const s=supervisedFixture({drop:'start',runtime:{
    async stopAndFence(identity){return {...identity,exited:true,fenced:fence}},
  }})
  const job=s.assignment(), other=s.assignment()
  await s.submit(job);await s.submit(other)
  await assert.rejects(s.make(s.channel).run(job),/lost acknowledgement/)
  assert.equal(s.launches(),0)
  await assert.rejects(s.make().run(job),{code:'controller_not_claimed'})
  await assert.rejects(s.make().recover(job),{code:'controller_termination_unverified'})
  await assert.rejects(s.make().run(other),{code:'controller_capacity'})
  fence=true
  assert.equal((await s.make().recover(job)).receipt.state,'failed')
  assert.equal((await s.make().run(other)).receipt.state,'succeeded')
  assert.equal(s.launches(),1)
})

test('a finish request lost before commit cannot publish audio and recovery does not rerun it',async()=>{
  const s=supervisedFixture(), job=s.assignment()
  await s.submit(job)
  await assert.rejects(s.make((operation,...args)=>{
    if(operation==='finish')throw Error('finish did not reach controller')
    return s.channel(operation,...args)
  }).run(job),{code:'controller_invalid_receipt'})
  assert.equal((await s.client('status',job)).state,'running')
  const recovered=await s.make().recover(job)
  assert.equal(recovered.receipt.state,'failed')
  assert.equal(recovered.wav,null)
  assert.equal(s.launches(),1)
})

test('timed out runtime stays occupied when exit proof is absent',async()=>{
  const s=supervisedFixture({runtime:{
    run:()=>new Promise(()=>{}),
    async stopAndFence(identity){return {...identity,exited:false,fenced:false}},
  }})
  const job={...s.assignment(),deadline:s.f.now()+100}
  await s.submit(job)
  await assert.rejects(s.make().run(job),{code:'controller_termination_unverified'})
  assert.equal((await s.client('status',job)).state,'running')
  await assert.rejects(s.make().recover(job),{code:'controller_termination_unverified'})
})

test('customer cancellation during supervised inference discards the WAV after verified exit',async()=>{
  const started=deferred(), result=deferred()
  const s=supervisedFixture({runtime:{run:async()=>{started.resolve();return result.promise}}})
  const abort=new AbortController(), job={...s.assignment(),signal:abort.signal}
  await s.submit(job)
  const pending=s.make().run(job)
  await started.promise
  assert.equal((await s.client('cancel',job)).state,'running')
  abort.abort()
  const outcome=await pending
  result.resolve(wav())
  assert.equal(outcome.receipt.state,'cancelled')
  assert.equal(outcome.receipt.resultHash,null)
  assert.equal(outcome.wav,null)
})

test('reference digest mismatch and malformed output cannot produce a successful receipt',async()=>{
  const wrong=supervisedFixture(), job={...wrong.assignment(),referenceSha256:'a'.repeat(64)}
  await wrong.submit(job)
  assert.equal((await wrong.make().run(job)).receipt.state,'failed')
  assert.equal(wrong.launches(),0)
  const malformed=supervisedFixture({runtime:{run:async()=>Buffer.from('invalid WAV')}})
  const second=malformed.assignment()
  await malformed.submit(second)
  assert.equal((await malformed.make().run(second)).receipt.state,'failed')
})

test('tampered assignment is rejected before it occupies the worker slot',async()=>{
  const s=supervisedFixture(), job=s.assignment()
  await s.submit(job)
  await assert.rejects(s.make().run({...job,text:'Substituted'}),{code:'controller_invalid_submission'})
  assert.equal((await s.client('status',job)).state,'accepted')
  assert.equal(s.launches(),0)
  assert.equal((await s.make().run(job)).receipt.state,'succeeded')
})

test('Qwen runtime verifies the image receipt independently of launcher termination',async()=>{
  const {createQwenRuntime}=require('../../netlify/lib/cloud-ai/provider/qwen-runtime.cjs')
  const revision=require('../../tools/gpu-smoke/model-manifest.json').revision
  const s=supervisedFixture(), job=s.assignment(), bytes=wav()
  const ready={status:'ready',revision}
  const generated={status:'generated',revision,size:bytes.length,sha256:digest(bytes)}
  let result={exitCode:0,wav:bytes,stdout:Buffer.from([ready,generated].map(x=>JSON.stringify(x)).join('\n'))}
  const runtime=createQwenRuntime({revision,stopAndFence:async()=>false,launch:async({input})=>{
    assert.deepEqual(JSON.parse(input),{text:job.text,refText:job.refText,referenceSha256:job.referenceSha256})
    return result
  }})
  assert.deepEqual(await runtime.run(job),bytes)
  result={...result,wav:wav(1200)}
  await assert.rejects(runtime.run(job),{code:'controller_invalid_receipt'})
  result={...result,exitCode:1,wav:bytes}
  await assert.rejects(runtime.run(job),{code:'controller_invalid_receipt'})
})
test('worker crash after start retains slot across restart; unavailable registry authorizes nothing',async()=>{
  const f=setup(),i=f.id(),client=f.channel(),worker=f.channel('worker'),workerId=randomUUID()
  await f.submit(client,i);const lease=await worker('claim',i,{workerId});await worker('start',i,{workerId,epoch:lease.epoch})
  // Drop the worker without sending any termination evidence.
  const restarted=f.channel('worker'),other=f.id();await f.submit(client,other)
  await assert.rejects(restarted('claim',other,{workerId:randomUUID()}))
  assert.equal((await client('cancel',i)).state,'running')
  f.offline();await assert.rejects(restarted('claim',other,{workerId:randomUUID()}),e=>e.code==='controller_registry_unavailable')
  f.online();assert.equal((await f.channel()('status',i)).state,'running')
})
test('controller failures and storage corruption release customer credits once without freeing unknown GPU work',async()=>{
  for(const mode of ['invalid','unavailable','corrupt-receipt']){
    const f=setup(),base=await fixture(),client=f.channel(),vault=createSyntheticVault({key:randomBytes(32)})
    const rawWorker=createSimulatedWorker({channel:f.channel('worker'),vault,generateSynthetic:async()=>mode==='invalid'?Buffer.from('bad'):wav()})
    const worker=mode==='corrupt-receipt'?{async run(i){const r=await rawWorker.run(i);return {...r,receipt:{...r.receipt,resultHash:'0'.repeat(64)}}}}:rawWorker
    const provider=createControlledSimulationProvider({client,worker,vault,readReference:async()=>wav()})
    const service=createCloudService({...base.dependencies,provider})
    await base.purchase();const job=await service.createJob('alice-token',await base.request())
    if(mode==='unavailable')f.offline()
    await service.runJob(job.id)
    const state=base.repository.snapshot(),saved=state.jobs.get(job.id)
    assert.equal(saved.status,'failed');assert.equal(state.ledger.filter(l=>l.kind==='release').length,1)
    assert.equal(state.ledger.filter(l=>l.kind==='capture').length,0)
    if(mode==='unavailable')assert.equal(saved.providerState,'occupied')
    await service.cancelJob('alice-token',job.id)
    assert.equal(base.repository.snapshot().ledger.filter(l=>l.kind==='release').length,1)
  }
})
