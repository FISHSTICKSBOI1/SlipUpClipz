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

    await t.test('isolated worker pulls one bound job and returns media only after independent execution proof', async () => {
      const { createPilotWorkerBroker, createPilotWorker } =
        require('../../netlify/lib/cloud-ai/provider/hosted-pilot.cjs')
      const { wav } = require('./fixtures.cjs')
      const { digest, PROFILE } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
      const reference = wav()
      const result = wav(1200)
      const shutdown = new AbortController()
      const prepared = { jobId: randomUUID(), executionId: randomUUID(), owner: 'alice',
        referenceId: randomUUID(), referenceSha256: digest(reference), text: 'A synthetic line.',
        refText: 'A synthetic reference.', language: 'English',
        model: { id: PROFILE.model, temperature: 1.05, subtalker_temperature: 1.05 },
        deadline: Date.now() + 15000, signal: shutdown.signal }
      let pilotClient, fence, reads = 0
      const broker = createPilotWorkerBroker({
        client: (...args) => pilotClient(...args),
        activeWorker: async () => ({ id, hostGeneration }),
        async readReference(binding) {
          assert.equal(binding.owner, 'alice')
          assert.equal(binding.executionId, prepared.executionId)
          reads++
          return reference
        },
      })
      const second = createWorkerTlsServer({ clientKey, lookup: p => inventory.get(p),
        tls: { ...serverIdentity, ca: [rotated.cert, outsider.cert] }, pilot: broker,
        verifyTermination: binding => binding.epoch === fence?.epoch && binding.resultHash === digest(result) &&
          binding.hostGeneration === hostGeneration ? { receiptId: randomUUID() } : false,
        repository: { async apply(request) {
          const { row, reply } = transition(rows.get(request.executionId), request, 0, 1)
          if (row) rows.set(request.executionId, row)
          return reply
        } },
      })
      const outsiderId = randomUUID()
      inventory.set(pin(outsider), { hostGeneration: randomUUID(), id: outsiderId, key,
        revoked: false, expiresAt: Date.now() + 60000 })
      await new Promise(resolve => second.server.listen(0, '127.0.0.1', resolve))
      const endpoint = 'https://127.0.0.1:' + second.server.address().port
      const transportFor = identity => createWorkerTlsTransport({ origin: endpoint,
        tls: { ...identity, ca: serverIdentity.cert } })
      const trusted = transportFor(rotated)
      const unrelated = transportFor(outsider)
      pilotClient = createChannel({ controller: second.controller, role: 'client', key: clientKey })
      const launch = createPilotWorker({ transport: trusted, workerId: id, key, runtime: {
        async run({ reference: received }) {
          assert.deepEqual(received, reference)
          return result
        },
        async stopAndFence(binding) {
          fence = binding
          return { ...binding, exited: true, fenced: true }
        },
      } })
      const output = broker.generate(randomUUID(), prepared)
      void output.catch(() => {})
      // Wait for the controller's accepted state without claiming the assignment.
      try {
        for (let i = 0; !rows.has(prepared.executionId) && i < 30; i++) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert(rows.has(prepared.executionId))
        await assert.rejects(unrelated.pilot('assignment'), { code: 'controller_authentication' })
        await assert.rejects(trusted.pilot('result', prepared.executionId, result), { code: 'controller_authentication' })
        const otherChannel = createChannel({ controller: unrelated, role: 'worker', key })
        await assert.rejects(otherChannel('claim', { jobId: prepared.jobId, executionId: prepared.executionId }, { workerId: outsiderId,
          fingerprint: rows.get(prepared.executionId).fingerprint }), { code: 'controller_authentication' })
        assert.equal(await launch.poll(), true)
        const receipt = await output
        assert.equal(receipt.completion.evidence.kind, 'supervised-pilot')
        assert.equal(receipt.outputSha256, digest(result))
        assert.deepEqual(receipt.wav, result)
        assert.equal(reads, 1)
        assert.equal(await launch.poll(), false)
      } finally {
        shutdown.abort()
        await new Promise(resolve => second.server.close(resolve))
      }
    })
  })
