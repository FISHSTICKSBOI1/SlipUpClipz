'use strict'

const {test} = require('node:test')
const assert = require('node:assert/strict')
const {X509Certificate, randomBytes, randomUUID, createHash} = require('node:crypto')
const {execFileSync} = require('node:child_process')
const {mkdtempSync, readFileSync, rmSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const {createChannel,transition} = require('../../netlify/lib/cloud-ai/provider/controller.cjs')
const {seal} = require('../../netlify/lib/cloud-ai/provider/protocol.cjs')
const {PROFILE_DIGEST} = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const {createWorkerTlsServer,createWorkerTlsTransport} =
  require('../../netlify/lib/cloud-ai/provider/worker-tls.cjs')

const openssl = process.env.CLOUD_AI_TEST_OPENSSL

test('mutual TLS rejects unregistered or revoked workers and preserves controller bindings across reconnection',
  {skip:!openssl && 'Set CLOUD_AI_TEST_OPENSSL to an existing OpenSSL executable'}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'slipup-worker-certs-'))
    t.after(() => rmSync(dir,{recursive:true,force:true}))
    const generate = (name, extension) => {
      execFileSync(openssl,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
        '-nodes','-days','2','-subj','/CN='+name,'-addext',extension,
        '-keyout',name+'.key','-out',name+'.pem'],{cwd:dir,stdio:'ignore',windowsHide:true,timeout:5000})
      return {key:readFileSync(join(dir,name+'.key')),cert:readFileSync(join(dir,name+'.pem'))}
    }
    const serverIdentity=generate('server','subjectAltName=IP:127.0.0.1')
    const first=generate('first','extendedKeyUsage=clientAuth')
    const rotated=generate('rotated','extendedKeyUsage=clientAuth')
    const outsider=generate('outsider','extendedKeyUsage=clientAuth')
    const untrusted=generate('untrusted','extendedKeyUsage=clientAuth')
    const hostGeneration=randomUUID(), id=randomUUID(), key=randomBytes(32), clientKey=randomBytes(32)
    const pin = identity => createHash('sha256').update(new X509Certificate(identity.cert).raw).digest('hex')
    const inventory=new Map([[pin(first),{hostGeneration,id,key,revoked:false,expiresAt:Date.now()+60000}]])
    const rows=new Map(), seen=new Set()
    let termination, observedHost
    const {server,controller}=createWorkerTlsServer({clientKey,lookup:p=>inventory.get(p),
      tls:{...serverIdentity,ca:[first.cert,rotated.cert,outsider.cert]},
      verifyTermination:async binding=>{
        observedHost=binding.hostGeneration
        return termination || false
      },repository:{async apply(request){
        if(seen.has(request.requestId)) throw Object.assign(Error(),{code:'controller_replay'})
        seen.add(request.requestId)
        const {row,reply}=transition(rows.get(request.executionId),request,0,1)
        if(row)rows.set(request.executionId,row)
        return reply
      }}})
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    t.after(()=>new Promise(resolve=>server.close(resolve)))
    const origin='https://127.0.0.1:'+server.address().port
    const transport=(identity,ca=serverIdentity.cert)=>createWorkerTlsTransport({origin,tls:{...identity,ca}})
    const worker=(identity,ca)=>createChannel({controller:transport(identity,ca),role:'worker',key})
    const client=createChannel({controller,role:'client',key:clientKey})
    const job={jobId:randomUUID(),executionId:randomUUID()}
    await client('submit',job,{profileDigest:PROFILE_DIGEST,fingerprint:'a'.repeat(64)})
    const {epoch}=await worker(first)('claim',job,{workerId:id,fingerprint:'a'.repeat(64)})
    await assert.rejects(worker(first,outsider.cert)('status',job,{workerId:id}),{code:'controller_transport_unavailable'})
    await assert.rejects(worker(untrusted)('status',job,{workerId:id}),{code:'controller_transport_unavailable'})
    await assert.rejects(worker(outsider)('status',job,{workerId:id}),{code:'controller_authentication'})
    await assert.rejects(worker(first)('start',job,{workerId:randomUUID(),epoch}),{code:'controller_authentication'})
    await assert.rejects(worker(first)('start',job,{workerId:id,epoch:randomUUID()}),{code:'controller_stale_authorization'})
    const session=inventory.get(pin(first))
    inventory.set(pin(rotated),{...session})
    session.revoked=true
    await assert.rejects(worker(first)('start',job,{workerId:id,epoch}),{code:'controller_authentication'})
    assert.equal((await worker(rotated)('start',job,{workerId:id,epoch})).state,'running')
    await assert.rejects(worker(rotated)('finish',job,{workerId:id,epoch,state:'failed',simulatedStopped:true}),
      {code:'controller_termination_unverified'})
    assert.equal(observedHost,hostGeneration)
    const frame=seal(key,'request',{requestId:randomUUID(),operation:'status',...job,
      expiresAt:Date.now()+5000,payload:{workerId:id}})
    await transport(rotated).exchange('worker',frame)
    await assert.rejects(transport(rotated).exchange('worker',frame),{code:'controller_replay'})
    inventory.get(pin(rotated)).expiresAt=Date.now()-1
    await assert.rejects(worker(rotated)('status',job,{workerId:id}),{code:'controller_authentication'})
    assert.equal((await client('status',job)).state,'running')
    inventory.get(pin(rotated)).expiresAt=Date.now()+60000
    termination={receiptId:randomUUID()}
    assert.equal((await worker(rotated)('finish',job,{workerId:id,epoch,state:'failed'})).receiptId,termination.receiptId)
  })
