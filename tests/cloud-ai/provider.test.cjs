'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {randomBytes,randomUUID}=require('node:crypto')
const {readFileSync}=require('node:fs')
const {createGpuAdapter}=require('../../netlify/lib/cloud-ai/provider/adapter.cjs')
const {PROFILE,PROFILE_DIGEST,digest}=require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const {seal,open}=require('../../netlify/lib/cloud-ai/provider/protocol.cjs')
const {createGpuSimulator}=require('./gpu-simulator.cjs')
const {wav,fixture}=require('./fixtures.cjs')
const {MODEL,createCloudService}=require('../../netlify/lib/cloud-ai/service.cjs')
const pause=()=>new Promise(resolve=>setTimeout(resolve,2))
async function until(predicate, step = pause) {
  for (let i=0; i<100; i++) { if (await predicate()) return; await step() }
  assert.fail('simulation did not reach expected state')
}
function controlledPolling(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const advance = async () => {
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(1)
  }
  return {
    until: predicate => until(predicate, advance),
    observe(pending) {
      let outcome
      pending.then(value => { outcome = { value } }, failure => { outcome = { failure } })
      return async () => {
        await until(() => outcome, advance)
        if ('failure' in outcome) throw outcome.failure
        return outcome.value
      }
    },
  }
}
function setup(options={}){
  const key=randomBytes(32),sim=createGpuSimulator({key,...options})
  const make=overrides=>createGpuAdapter({transport:sim.transport,key,readReference:async()=>wav(),pollIntervalMs:1,requestTimeoutMs:100,...overrides})
  const request=()=>({jobId:randomUUID(),executionId:randomUUID(),owner:'alice',referenceId:'ref',referenceSha256:digest(wav()),text:'Synthetic prompt',refText:'Editable microphone transcript',language:'English',model:MODEL,deadline:Date.now()+5000})
  return {key,sim,make,request}
}
test('profile mirrors production synthesize without copying dev experiment settings',()=>{
  const source=readFileSync(require.resolve('../../ai/server.py'),'utf8')
  assert.ok(source.includes('Qwen/Qwen3-TTS-12Hz-0.6B-Base'))
  assert.match(source,/dtype=torch.bfloat16/);assert.match(source,/attn_implementation="sdpa"/)
  assert.match(source,/VOICE_CLONE_TEMPERATURE = 1.05/);assert.match(source,/VOICE_CLONE_SUBTALKER_TEMPERATURE = 1.05/)
  assert.equal(PROFILE.x_vector_only_mode,false);assert.equal(PROFILE.serializedInference,true)
  for(const [name,value] of Object.entries(PROFILE.samplingFallback))assert.ok(source.includes(`"${name}": ${typeof value==='boolean'?(value?'True':'False'):Number.isInteger(value)&&['top_p','subtalker_top_p'].includes(name)?value+'.0':value}`))
  assert.equal(PROFILE.samplingSource,'model.generate_defaults-with-fallback')
  assert.equal(PROFILE.referenceTransform,'none');assert.equal(PROFILE_DIGEST.length,64)
})
test('authenticated encrypted submission polls then retrieves exact result with terminal evidence',async t=>{
  const clock=controlledPolling(t)
  const f=setup();f.sim.plan({polls:3});const events=[],provider=f.make(),request=f.request()
  const result=await clock.observe(provider.generate({...request,onProgress:async p=>events.push(p)}))()
  assert.deepEqual(result.wav,wav());assert.equal(result.completion.executionId,request.executionId)
  assert.equal(result.completion.evidence.kind,'simulation');assert.equal(events.length,1)
  assert.equal(f.sim.summary().starts,1);assert.equal(f.sim.summary().privateReferences,0)
})
test('frames conceal prompt/audio, reject wrong keys, tampering, direction reflection and replay',async()=>{
  const f=setup(),message={private:'never log this synthetic prompt'},frame=seal(f.key,'request',message)
  assert.ok(!JSON.stringify(frame).includes(message.private));assert.deepEqual(open(f.key,'request',frame),message)
  for(const action of [()=>open(randomBytes(32),'request',frame),()=>open(f.key,'response',frame),()=>open(f.key,'request',{...frame,tag:Buffer.alloc(16).toString('base64')})])assert.throws(action,e=>e.code==='provider_authentication_failed')
  let captured
  const provider=f.make({transport:{kind:'in-process-simulation',exchange:async frame=>{captured=frame;return f.sim.transport.exchange(frame)}}})
  await provider.reconcile({...f.request(),cancel:false})
  await assert.rejects(f.sim.transport.exchange(captured))
})
test('unsupported models, changed sampling, foreign references and malformed audio cannot submit',async()=>{
  const f=setup()
  for(const patch of [{model:{...MODEL,id:'Qwen/Qwen3-TTS-12Hz-1.7B-Base'}},{model:{...MODEL,temperature:0.7}},{language:'Auto'},{refText:''}]){
    await assert.rejects(f.make().generate({...f.request(),...patch}));assert.equal(f.sim.summary().submissions,0)
  }
  await assert.rejects(f.make({readReference:async()=>Buffer.from('invalid')}).generate(f.request()))
  await assert.rejects(f.make().generate({...f.request(),referenceSha256:'0'.repeat(64)}))
  assert.equal(f.sim.summary().submissions,0)
  assert.throws(()=>f.make({transport:{kind:'https',exchange:()=>{throw Error('must not call')}}}))
})
test('duplicate submissions and bounded worker queue do not duplicate GPU execution',async t=>{
  const clock=controlledPolling(t)
  const f=setup({maxRunning:1,maxQueued:1});f.sim.plan({auto:false});f.sim.plan({auto:false})
  const request=f.request(),a=clock.observe(f.make().generate(request)),duplicate=clock.observe(f.make().generate(request))
  await clock.until(()=>f.sim.summary().running===1)
  const second=f.request(),b=clock.observe(f.make().generate(second));await clock.until(()=>f.sim.summary().queued===1)
  const rejected=await f.make().generate(f.request());assert.equal(rejected.completion.disposition,'absent_fenced')
  assert.equal(f.sim.summary().starts,1);assert.deepEqual(f.sim.readReference(request.executionId),wav())
  f.sim.advance(request.executionId);await a();await duplicate();assert.equal(f.sim.summary().starts,2)
  f.sim.advance(second.executionId);await b();assert.equal(f.sim.summary().peakRunning,1)
})
test('lost submit reply causes discovery, never automatic resubmission',async()=>{
  const f=setup();f.sim.plan({auto:false,cancel:'defer'});f.sim.fault('submit','network-after')
  const request=f.request(),provider=f.make()
  await assert.rejects(provider.generate(request));assert.equal(f.sim.summary().submissions,1)
  assert.equal((await provider.reconcile({...request,cancel:true})).disposition,'in_progress')
  f.sim.advance(request.executionId)
  assert.equal((await provider.reconcile({...request,cancel:true})).terminal,true)
  assert.equal(f.sim.summary().submissions,1)
})
test('missing execution is unknown until permanent cancel fence rejects even a delayed first submit',async t=>{
  const clock=controlledPolling(t)
  const f=setup(),provider=f.make(),request=f.request()
  assert.equal((await provider.reconcile(request)).disposition,'unknown')
  const release=f.sim.hold('submit'),pending=clock.observe(provider.generate(request))
  await clock.until(()=>f.sim.summary().requests>=2)
  const ack=await provider.cancel(request);assert.equal(ack.disposition,'absent_fenced')
  release();const result=await pending();assert.equal(result.completion.disposition,'absent_fenced');assert.equal(f.sim.summary().starts,0)
  const retry=await f.make().generate(request);assert.equal(retry.completion.disposition,'absent_fenced');assert.equal(f.sim.summary().starts,0)
})
test('cancel acknowledgement while execution still runs never proves termination',async()=>{
  const f=setup();f.sim.plan({auto:false,cancel:'defer'});const provider=f.make(),request=f.request(),pending=provider.generate(request)
  await until(()=>f.sim.summary().running===1)
  assert.equal((await provider.cancel(request)).terminal,undefined)
  assert.deepEqual(f.sim.readReference(request.executionId),wav())
  f.sim.advance(request.executionId,'cancelled');assert.equal((await pending).wav,null)
  assert.equal((await provider.cancel(request)).terminal,true)
})
test('timeout/abort bounds ignored signals and late replies cannot change returned outcome',async()=>{
  const f=setup(),provider=f.make({requestTimeoutMs:250}),request=f.request(),release=f.sim.hold('submit','after')
  await assert.rejects(provider.generate(request),e=>e.code==='provider_timeout')
  release();await pause();assert.equal(f.sim.summary().submissions,1)
  assert.equal((await provider.cancel(request)).terminal,true)
  const g=setup();g.sim.fault('submit','timeout');const abort=new AbortController(),p=g.make().generate({...g.request(),signal:abort.signal})
  await until(()=>g.sim.summary().requests===1);abort.abort();await assert.rejects(p,e=>e.code==='generation_stopped')
})
test('provider outage and lost registry fail closed; recovered registry preserves fences',async()=>{
  const f=setup(),r=f.request(),provider=f.make();await provider.cancel(r)
  f.sim.outage();assert.equal((await provider.cancel(r)).disposition,'unknown')
  f.sim.restart({registryAvailable:false});assert.equal((await provider.cancel(r)).disposition,'unknown')
  f.sim.restart();assert.equal((await provider.cancel(r)).disposition,'absent_fenced')
  assert.equal((await provider.generate(r)).completion.disposition,'absent_fenced');assert.equal(f.sim.summary().starts,0)
})
test('authenticated response arriving after its deadline is classified as a timeout',async()=>{
  const f=setup(), at=Date.now()
  let clock=at
  const provider=f.make({now:()=>clock,transport:{kind:'in-process-simulation',async exchange(frame){
    const reply=await f.sim.transport.exchange(frame)
    clock+=100
    return reply
  }}})
  await assert.rejects(provider.generate(f.request()),{code:'provider_timeout'})
  assert.equal(f.sim.summary().submissions,1)
})
test('inconsistent/unauthenticated receipts and raw not-found do not release occupancy',async()=>{
  for(const fault of ['wrong-identity','corrupt-frame','non-durable','wrong-profile','bare-not-found']){
    const f=setup(),r=f.request(),provider=f.make();f.sim.fault('cancel',fault)
    const ack=await provider.cancel(r);assert.equal(ack.terminal,undefined);assert.notEqual(ack.disposition,'absent_fenced')
  }
  const f=setup();let previous
  const provider=f.make({transport:{kind:'in-process-simulation',exchange:async frame=>previous||(previous=await f.sim.transport.exchange(frame))}})
  await provider.cancel(f.request());assert.equal((await provider.cancel(f.request())).disposition,'unknown')
})
test('result retrieval outage/corruption preserves execution proof without returning usable audio',async()=>{
  // Give normal submit/status enough scheduling headroom under parallel tests.
  for(const fault of ['network-before','corrupt-frame','timeout']){
    const f=setup();f.sim.fault('result',fault)
    const result=await f.make({requestTimeoutMs:250}).generate(f.request())
    assert.equal(result.completion.terminal,true);assert.equal(result.wav,null);assert.equal(f.sim.summary().running,0)
  }
  const f=setup();f.sim.plan({corruptResult:true});assert.equal((await f.make().generate(f.request())).wav,null)
})
test('adaptor concurrency, polling and registry memory limits fail closed',async()=>{
  const f=setup();f.sim.plan({auto:false});const provider=f.make({maxInFlight:1,maxPolls:1}),r=f.request()
  const pending=provider.generate(r);await assert.rejects(provider.generate(f.request()),e=>e.code==='provider_capacity_exhausted')
  await assert.rejects(pending,e=>e.code==='provider_timeout');await provider.cancel(r)
  const g=setup({maxExecutions:1});await g.make().cancel(g.request())
  assert.equal((await g.make().cancel(g.request())).disposition,'unknown');assert.equal(g.sim.summary().executions,1)
})
test('stalled progress persistence is bounded and never triggers a second submission',async()=>{
  const f=setup(),r=f.request(),provider=f.make({requestTimeoutMs:10})
  await assert.rejects(provider.generate({...r,onProgress:()=>new Promise(()=>{})}),e=>e.code==='provider_timeout')
  assert.equal(f.sim.summary().submissions,1)
  assert.equal((await provider.cancel(r)).terminal,true)
})
test('service integration captures once and retains authenticated terminal evidence',async()=>{
  const f=await fixture();await f.purchase();const req=await f.request(),key=randomBytes(32)
  const sim=createGpuSimulator({key,now:f.now}),provider=createGpuAdapter({transport:sim.transport,key,now:f.now,pollIntervalMs:1,
    readReference:async({owner,referenceId})=>{const r=f.references.get(referenceId);assert.equal(owner,r.owner);return r.wav}})
  const service=createCloudService({...f.dependencies,provider}),j=await service.createJob('alice-token',req)
  await Promise.all([service.runJob(j.id),service.runJob(j.id)])
  assert.equal((await service.getJob('alice-token',j.id)).status,'succeeded')
  assert.equal(f.repository.snapshot().jobs.get(j.id).providerCompletion.attestation.kind,'simulation')
  assert.equal(f.repository.snapshot().ledger.filter(l=>l.kind==='capture').length,1)
  assert.equal(sim.summary().starts,1)
})
test('simulation dependency files contain no networking implementation or production wiring',()=>{
  for(const file of ['../../netlify/lib/cloud-ai/provider/adapter.cjs','../../netlify/lib/cloud-ai/provider/protocol.cjs','./gpu-simulator.cjs']){
    const source=readFileSync(require.resolve(file),'utf8')
    assert.doesNotMatch(source,/(?:require\(['"](?:node:)?(?:http|https|net|tls)|\bfetch\s*\(|new WebSocket)/)
  }
  for(const file of ['../../netlify/lib/cloud-ai/http.cjs','../../ai/server.py']){
    const source=readFileSync(require.resolve(file),'utf8');assert.doesNotMatch(source,/provider\/adapter|gpu-simulator/)
  }
})
