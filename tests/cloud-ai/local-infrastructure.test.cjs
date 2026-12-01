'use strict'
const { test }=require('node:test')
const assert=require('node:assert/strict')
const { randomBytes,randomUUID }=require('node:crypto')
const { mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync }=require('node:fs')
const { tmpdir }=require('node:os')
const { join }=require('node:path')
const { spawnSync, spawn }=require('node:child_process')
const { once }=require('node:events')
const { setTimeout: pause }=require('node:timers/promises')
const { DatabaseSync }=require('node:sqlite')
const { python, launcherCredentials }=require('./windows-launcher-fixture.cjs')
const { createLocalLauncher }=require('../../netlify/lib/cloud-ai/provider/local-launcher.cjs')
const { createLocalAudioBroker,createBrokerOutputMedia }=require('../../netlify/lib/cloud-ai/private-audio-local.cjs')
const { digest }=require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const { wav,deferred }=require('./fixtures.cjs')

function scratch(t) {
  const directory=mkdtempSync(join(tmpdir(),'slipupclipz-local-infra-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true}))
  return directory
}

const windows={skip:!python&&'Windows and existing Python required'}

test('local child exit and hash survive launcher restart; duplicates and forged bindings fail',windows,async t=>{
  const directory=scratch(t), bytes=wav()
  const b={jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),epoch:randomUUID()}
  const config={...launcherCredentials(),directory,executable:process.execPath,args:['-e',
    `if(process.env.RUNPOD_API_KEY)process.exit(1);process.stdout.write(require(${JSON.stringify(require.resolve('./fixtures.cjs'))}).wav())`],
    authorize:async(_op,target)=>Object.keys(b).every(k=>b[k]===target[k])}
  const first=createLocalLauncher(config), restarted=createLocalLauncher(config)
  const request={...b,input:Buffer.from('{}'),deadline:Date.now()+15000,fingerprint:'a'.repeat(64)}
  const attempts=await Promise.allSettled([first.launch(request),restarted.launch(request)])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(attempts.find(x=>x.status==='rejected').reason.code,'controller_duplicate_execution')
  const file=join(directory,b.executionId+'.exit')
  const signed=JSON.parse(readFileSync(file))
  assert.ok(attempts.find(x=>x.status==='fulfilled').value.wav?.equals(bytes),
    `unexpected worker exit: ${signed.row.outcome}, exit ${signed.row.exitCode}, members ${signed.row.members}`)
  assert.ok(signed.row.pid>0)
  assert.match(signed.row.created,/^\d+$/)
  const fence=await restarted.stopAndFence(b)
  assert.equal(fence.resultHash,digest(bytes))
  assert.deepEqual(await restarted.verifyTermination({...b,state:'succeeded',resultHash:digest(bytes)}),{receiptId:fence.receiptId})
  assert.equal(await restarted.verifyTermination({...b,state:'succeeded',resultHash:'b'.repeat(64)}),false)
  await assert.rejects(restarted.stopAndFence({...b,epoch:randomUUID()}),{code:'controller_authentication'})
  signed.row.resultHash='b'.repeat(64)
  writeFileSync(file,JSON.stringify(signed))
  await assert.rejects(restarted.verifyTermination({...b,state:'succeeded',resultHash:signed.row.resultHash}),
    {code:'controller_registry_unavailable'})
})

test('an independent launcher requests cancellation without assuming the live job exited',windows,async t=>{
  const b={jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),epoch:randomUUID()}
  const config={...launcherCredentials(),directory:scratch(t),executable:process.execPath,args:['-e','setInterval(()=>{},1000)'],authorize:async()=>true}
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

function treeConfig(t, mode) {
  const directory=scratch(t), ready=join(directory,'descendant-ready')
  const descendant=`require('fs').writeFileSync(${JSON.stringify(ready)},String(process.pid));setTimeout(()=>{},7000)`
  const worker=`
    const {spawn}=require('child_process'),fs=require('fs')
    process.stdout.write(require(${JSON.stringify(require.resolve('./fixtures.cjs'))}).wav())
    spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore'}).unref()
    if(${JSON.stringify(mode)}==='exit'){
      const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(ready)})){clearInterval(timer);process.exit(23)}},10)
    }else setTimeout(()=>{},7000)
  `
  return {ready, config:{...launcherCredentials(),directory,executable:process.execPath,args:['-e',worker],authorize:async()=>true}}
}

async function until(check) {
  for(let i=0;i<150;i++){if(check())return;await pause(20)}
  assert.fail('fixture did not reach the expected state')
}

function assignment(deadline=Date.now()+5000) {
  return {jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),epoch:randomUUID(),
    input:Buffer.from('{}'),deadline,fingerprint:'a'.repeat(64)}
}

test('Windows job contains a detached descendant after parent crash and proves the full tree stopped',windows,async t=>{
  const {ready,config}=treeConfig(t,'exit'), request=assignment()
  const launcher=createLocalLauncher(config)
  assert.equal((await launcher.launch(request)).wav,null)
  assert.ok(existsSync(ready))
  const {row}=JSON.parse(readFileSync(join(config.directory,request.executionId+'.exit')))
  assert.equal(row.outcome,'descendants_stopped')
  assert.equal(row.exitCode,23)
  assert.equal(row.active,0)
  assert.ok(row.members>=2)
  const replacement=createLocalLauncher(config)
  const fences=await Promise.all([replacement.stopAndFence(request),replacement.stopAndFence(request)])
  assert.equal(fences[0].receiptId,row.receiptId)
  assert.deepEqual(fences[1],fences[0])
  assert.equal(await replacement.verifyTermination({...request,state:'succeeded',resultHash:digest(wav())}),false)
})

test('Windows job cancels and times out live trees before accepting late output',windows,async t=>{
  for(const cancel of [true,false]){
    const {ready,config}=treeConfig(t,'hang'), request=assignment(Date.now()+(cancel?8000:3000))
    const abort=new AbortController()
    const launcher=createLocalLauncher(config)
    const running=launcher.launch({...request,signal:abort.signal})
    await until(()=>existsSync(ready))
    if(cancel)abort.abort()
    assert.equal((await running).wav,null)
    const {row}=JSON.parse(readFileSync(join(config.directory,request.executionId+'.exit')))
    assert.equal(row.outcome,'stopped')
    assert.equal(row.active,0)
    assert.ok(row.members>=2)
  }
})

test('a killed launcher leaves durable intent; recovery never invents an exit or starts again',windows,async t=>{
  const {ready,config}=treeConfig(t,'hang'), request=assignment()
  const launched=spawn(process.execPath,['-e',`
    const {config,request}=JSON.parse(require('fs').readFileSync(0,'utf8'))
    const {createLocalLauncher}=require(${JSON.stringify(require.resolve('../../netlify/lib/cloud-ai/provider/local-launcher.cjs'))})
    createLocalLauncher({...config,evidenceKey:Buffer.from(config.evidenceKey,'hex'),authorize:()=>true})
      .launch({...request,input:Buffer.from('{}')}).catch(()=>process.exit(1))
  `],{stdio:['pipe','ignore','ignore'],windowsHide:true,env:{SystemRoot:process.env.SystemRoot}})
  const closed=once(launched,'close')
  launched.stdin.end(JSON.stringify({config:{...config,evidenceKey:config.evidenceKey.toString('hex')},request}))
  try {await until(()=>existsSync(ready))}
  finally {launched.kill();await closed}
  const replacement=createLocalLauncher(config)
  for(let i=0;i<2;i++){
    assert.equal((await replacement.stopAndFence(request)).fenced,false)
    assert.equal(await replacement.verifyTermination({...request,state:'failed'}),false)
  }
  await assert.rejects(replacement.launch(request),{code:'controller_duplicate_execution'})
  const absent=assignment()
  assert.equal((await replacement.stopAndFence(absent)).fenced,true)
  await assert.rejects(replacement.launch(absent),{code:'controller_duplicate_execution'})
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

test('broker rejects corrupted or unreadable ciphertext on both read and receipt replay',async t=>{
  const filename=join(scratch(t),'audio.sqlite'), key=randomBytes(32), bytes=wav()
  const jobId=randomUUID(), writeId=randomUUID(), target={jobId,writeId,owner:'alice',objectKey:`tmp/outputs/${jobId}/${writeId}`}
  let now=Date.now()
  const config={filename,key,authorize:()=>true,now:()=>now}
  const options={expiresAt:now+1000}
  const first=createLocalAudioBroker(config)
  await first.put(target,bytes,options)
  first.close()
  assert.throws(()=>createLocalAudioBroker({...config,key:undefined}),/Invalid local audio broker configuration/)
  const wrong=createLocalAudioBroker({...config,key:randomBytes(32)})
  try {
    await assert.rejects(wrong.read(target),{code:'storage_unavailable'})
    await assert.rejects(wrong.put(target,bytes,options),{code:'storage_unavailable'})
  } finally {wrong.close()}
  const next=createLocalAudioBroker(config), tamper=new DatabaseSync(filename)
  try {
    await assert.rejects(next.read({...target,owner:'bob'}),{code:'storage_forbidden'})
    now=options.expiresAt
    await assert.rejects(next.read(target),{code:'output_unavailable'})
    now--
    tamper.exec('UPDATE audio SET ciphertext=zeroblob(length(ciphertext))')
    await assert.rejects(next.read(target),{code:'storage_unavailable'})
    await assert.rejects(next.put(target,bytes,options),{code:'storage_unavailable'})
    const {fenceId}=await next.fence(target)
    await assert.rejects(next.delete(target,{fenceId:randomUUID()}),{code:'storage_forbidden'})
    await next.delete(target,{fenceId})
  } finally {next.close();tamper.close()}
  const recovered=createLocalAudioBroker(config)
  try {
    await assert.rejects(recovered.put(target,bytes,options),{code:'storage_unavailable'})
    await assert.rejects(recovered.read(target),{code:'output_unavailable'})
  } finally {recovered.close()}
})
