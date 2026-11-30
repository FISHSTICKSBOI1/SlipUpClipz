'use strict'

const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { test } = require('node:test')
const { createSyntheticPilotPolicy, createSyntheticExitVerifier, isSyntheticPilotPolicy } =
  require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { requestDigest } = require('../../netlify/lib/cloud-ai/references.cjs')
const { createPilotMedia } = require('../../netlify/lib/cloud-ai/pilot-media.cjs')
const { createPilotWorkerBroker } = require('../../netlify/lib/cloud-ai/provider/hosted-pilot.cjs')

function fixture() {
  const owner = 'pilot_' + 'a'.repeat(64)
  const prompt = { text:'Approved line', refText:'Approved reference' }
  const second = { ...prompt, text:'Second approved line' }
  const target = { organization:'slipupclipz', project:'default', group:'slipupclipz-cloud-desktop-synthetic-test',
    id:randomUUID(), image:'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:' + 'a'.repeat(64) }
  const fixtures = [prompt,second].map((input,i)=>({owner,referenceSha256:String(i+1).repeat(64),
    promptDigest:requestDigest(input)}))
  const config = {deployment:'isolated-synthetic-pilot', target, fixtures}
  return { config, target, fixtures, owner, prompt, second }
}

test('synthetic policy rejects production and hosted configuration, unpinned targets and invalid rosters', () => {
  const {config,target,fixtures} = fixture()
  const rejected = /invalid_synthetic_pilot_configuration/
  const policy = createSyntheticPilotPolicy(config)
  assert(isSyntheticPilotPolicy(policy))
  assert(!isSyntheticPilotPolicy({...policy}))
  for (const changes of [{deployment:'production'},{deployment:undefined},{fixtures:[]},{fixtures:[fixtures[0],fixtures[0]]},
    {fixtures:[{...fixtures[0],owner:'customer'}]}, {fixtures:[{...fixtures[0],referenceSha256:'bad'}]},
    {fixtures:[{...fixtures[0],promptDigest:'bad'}]},
    {target:{...target,group:'slipupclipz-cloud-desktop-production'}}, {target:{...target,project:'other'}},
    {target:{...target,organization:'other'}},{target:{...target,id:'new'}},{target:{...target,image:'ghcr.io/approved:latest'}}]) {
    assert.throws(()=>createSyntheticPilotPolicy({...config,...changes}),rejected)
  }
  const roster = ['a','b','c'].map(value=>({...fixtures[0],owner:'pilot_'+value.repeat(64)}))
  assert.throws(()=>createSyntheticPilotPolicy({...config,fixtures:roster}),rejected)
  for (const changes of [{id:randomUUID()},{group:target.group+'-diff'},{image:target.image.replace(/a$/,'b')}]) {
    assert.throws(()=>policy.assertTarget({...target,...changes}),rejected)
  }
  for (const [key,value] of Object.entries({NODE_ENV:'production',CONTEXT:'production',NETLIFY:'true',AWS_LAMBDA_FUNCTION_NAME:'worker'})) {
    const old = process.env[key]
    try {
      process.env[key] = value
      assert.throws(()=>createSyntheticPilotPolicy(config),rejected)
      assert.throws(()=>policy.assertTarget(target),rejected)
    } finally { if (old === undefined) delete process.env[key]; else process.env[key] = old }
  }
  assert.throws(()=>createPilotMedia({filename:'default-pilot.sqlite',key:Buffer.alloc(32),query:()=>{},syntheticPolicy:policy}),
    /pilot_broker_configuration/)
})

test('synthetic policy keeps each fixture pair bound and rejects unapproved persisted work before worker dispatch', async () => {
  const {config,fixtures,owner,prompt,second} = fixture(), policy = createSyntheticPilotPolicy(config)
  const denied = {code:'synthetic_fixture_denied'}
  policy.assertFixture(owner,fixtures[0].referenceSha256,requestDigest(prompt))
  policy.assertFixture(owner,fixtures[1].referenceSha256,requestDigest(second))
  assert.throws(()=>policy.assertFixture(owner,fixtures[1].referenceSha256,requestDigest(prompt)),denied)
  assert.throws(()=>policy.assertReference('pilot_'+'b'.repeat(64),fixtures[0].referenceSha256),denied)
  assert.throws(()=>policy.assertPrompt(owner,{...prompt,refText:'Other reference transcript'}),denied)
  let activity = 0
  const broker = createPilotWorkerBroker({syntheticPolicy:policy, client:()=>{activity++},activeWorker:()=>{activity++},
    readReference:()=>{activity++}})
  await assert.rejects(broker.generate(randomUUID(),{...prompt,owner,referenceSha256:fixtures[1].referenceSha256,
    deadline:Date.now()+60_000,signal:new AbortController().signal}),denied)
  assert.equal(activity,0)
})

test('the synthetic exit verifier requires a matching exit, output and future-launch fence', async () => {
  const binding = {jobId:randomUUID(),executionId:randomUUID(),workerId:randomUUID(),hostGeneration:randomUUID(),
    epoch:randomUUID(),state:'succeeded',resultHash:'a'.repeat(64)}
  const proof = { ...binding,kind:'synthetic-direct-process-v1',exitCode:0,exited:true,launchFenced:true,receiptId:randomUUID() }
  assert.deepEqual(await createSyntheticExitVerifier(()=>proof)(binding),{receiptId:proof.receiptId})
  for (const changes of [{kind:'supervised-pilot'},{exitCode:1},{exited:false},{launchFenced:false},{receiptId:'invalid'},
    {jobId:randomUUID()},{executionId:randomUUID()},{epoch:randomUUID()},{workerId:randomUUID()},
    {hostGeneration:randomUUID()},{state:'failed'},{resultHash:'b'.repeat(64)}]) {
    assert.equal(await createSyntheticExitVerifier(()=>({...proof,...changes}))(binding),false)
  }
  const abort = new AbortController(); abort.abort()
  assert.equal(await createSyntheticExitVerifier(()=>assert.fail('called without authorization'))(binding,{signal:abort.signal}),false)
  assert.equal(await createSyntheticExitVerifier(()=>true)(binding),false)
})
