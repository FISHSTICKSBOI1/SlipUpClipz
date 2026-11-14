'use strict'
const { test }=require('node:test')
const assert=require('node:assert/strict')
const { randomBytes,randomUUID }=require('node:crypto')
const { mkdtempSync,rmSync,readFileSync }=require('node:fs')
const { tmpdir }=require('node:os')
const { join }=require('node:path')
const { spawnSync }=require('node:child_process')
const { createLocalLauncher }=require('../../netlify/lib/cloud-ai/provider/local-launcher.cjs')
const { createLocalAudioBroker,createBrokerOutputMedia }=require('../../netlify/lib/cloud-ai/private-audio-local.cjs')
const { digest }=require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const { wav,deferred }=require('./fixtures.cjs')

function scratch(t) {
  const directory=mkdtempSync(join(tmpdir(),'slipupclipz-local-infra-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true}))
  return directory
}

test('local child exit and hash survive launcher restart; duplicates and forged bindings fail',async t=>{
  const directory=scratch(t), bytes=wav()
  const b={jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),epoch:randomUUID()}
  const config={directory,executable:process.execPath,args:['-e',
    `if(process.env.RUNPOD_API_KEY)process.exit(1);process.stdout.write(require(${JSON.stringify(require.resolve('./fixtures.cjs'))}).wav())`],
    authorize:async(_op,target)=>Object.keys(b).every(k=>b[k]===target[k])}
  const first=createLocalLauncher(config), restarted=createLocalLauncher(config)
  const request={...b,input:Buffer.from('{}'),deadline:Date.now()+5000,fingerprint:'a'.repeat(64)}
  const attempts=await Promise.allSettled([first.launch(request),restarted.launch(request)])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(attempts.find(x=>x.status==='rejected').reason.code,'controller_duplicate_execution')
  assert.deepEqual(attempts.find(x=>x.status==='fulfilled').value.wav,bytes)
  assert.ok(JSON.parse(readFileSync(join(directory,b.executionId+'.pid'))).pid>0)
  assert.equal((await restarted.stopAndFence(b)).resultHash,digest(bytes))
  assert.equal(await restarted.verifyTermination({...b,state:'succeeded',resultHash:digest(bytes)}),true)
  assert.equal(await restarted.verifyTermination({...b,state:'succeeded',resultHash:'b'.repeat(64)}),false)
  await assert.rejects(restarted.stopAndFence({...b,epoch:randomUUID()}),{code:'controller_authentication'})
})

test('a restarted launcher cannot infer exit while the original launcher can stop its live child',async t=>{
  const b={jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),epoch:randomUUID()}
  const config={directory:scratch(t),executable:process.execPath,args:['-e','setInterval(()=>{},1000)'],authorize:async()=>true}
  const first=createLocalLauncher(config), restarted=createLocalLauncher(config)
  const running=first.launch({...b,input:Buffer.from('{}'),deadline:Date.now()+5000,fingerprint:'a'.repeat(64)})
  try {
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal((await restarted.stopAndFence(b)).exited,false)
    await assert.rejects(first.stopAndFence({...b,epoch:randomUUID()}),{code:'controller_stale_authorization'})
    assert.equal((await first.stopAndFence(b)).exited,true)
    assert.equal((await running).wav,null)
    assert.equal((await restarted.stopAndFence(b)).exited,true)
  }finally{await first.stopAndFence(b);await running}
})

test('broker commit replays across independent connections and fences delayed bytes',async t=>{
  const directory=scratch(t), key=randomBytes(32), bytes=wav(), jobId=randomUUID(),writeId=randomUUID()
  bytes.fill(123,44)
  const gate=deferred(), entered=deferred()
  const target={owner:'alice',jobId,writeId,objectKey:`tmp/outputs/${jobId}/${writeId}`}
  const config={filename:join(directory,'audio.sqlite'),key,authorize:async(operation,b,options)=>{
    if(operation==='put'&&options.delay){entered.resolve();await gate.promise}
    return b.owner==='alice'
  }}
  const first=createLocalAudioBroker(config)
  const options={expiresAt:Date.now()+30000,sha256:digest(bytes)}
  const receipt=await first.put(target,bytes,options)
  first.close()
  const next=createLocalAudioBroker(config), other=createLocalAudioBroker(config)
  try {
    assert.equal(readFileSync(config.filename).includes(bytes.subarray(44,1000)),false)
    assert.deepEqual(await next.put(target,bytes,options),receipt)
    assert.deepEqual(await createBrokerOutputMedia(next).readOutput(jobId,target),bytes)
    await assert.rejects(next.read({...target,owner:'bob'}),{code:'storage_forbidden'})
    await assert.rejects(next.put(target,bytes,{...options,expiresAt:options.expiresAt+1}),{code:'storage_unavailable'})
    const late=next.put(target,bytes,{...options,delay:true})
    await entered.promise
    await createBrokerOutputMedia(other).deleteOutput(jobId,target)
    await createBrokerOutputMedia(other).deleteOutput(jobId,target)
    gate.resolve()
    await assert.rejects(late,{code:'storage_unavailable'})
    await assert.rejects(next.read(target),{code:'output_unavailable'})
  } finally {next.close();other.close()}
})

test('a broker commit survives an abrupt process exit before its reply',async t=>{
  const filename=join(scratch(t),'audio.sqlite'), key=randomBytes(32), bytes=wav()
  const jobId=randomUUID(), writeId=randomUUID(), target={jobId,writeId,owner:'alice',objectKey:`tmp/outputs/${jobId}/${writeId}`}
  const expiresAt=Date.now()+30000
  const child=spawnSync(process.execPath,['-e',`
    const {createLocalAudioBroker}=require(${JSON.stringify(require.resolve('../../netlify/lib/cloud-ai/private-audio-local.cjs'))})
    const {wav}=require(${JSON.stringify(require.resolve('./fixtures.cjs'))})
    const request=JSON.parse(require('node:fs').readFileSync(0,'utf8'))
    const broker=createLocalAudioBroker({filename:request.filename,key:Buffer.from(request.key,'hex'),authorize:()=>true})
    broker.put(request.target,wav(),{expiresAt:request.expiresAt}).then(()=>process.exit(73))
  `],{input:JSON.stringify({filename,key:key.toString('hex'),target,expiresAt}),timeout:5000,windowsHide:true,env:{}})
  assert.equal(child.status,73)
  const reopened=createLocalAudioBroker({filename,key,authorize:()=>true})
  try {
    assert.deepEqual(await reopened.read(target),bytes)
    assert.equal((await reopened.put(target,bytes,{expiresAt})).sha256,digest(bytes))
  } finally { reopened.close() }
})
