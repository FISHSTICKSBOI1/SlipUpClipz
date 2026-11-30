const { test } = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { createCloudHandler, createVerifiedCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { createCloudService, CloudError } = require('../../netlify/lib/cloud-ai/service.cjs')
const { fixture } = require('./fixtures.cjs')

test('HTTP boundary is disabled by default and never exposes administrative operations', async () => {
  assert.equal((await createCloudHandler()({})).statusCode, 503)
  const f = await fixture(), handler = createCloudHandler({ service: f.service, enabled: true })
  assert.equal((await handler({ path: '/cloud-ai/balance', httpMethod: 'GET' })).statusCode, 401)
  for (const path of ['/cloud-ai/purchases', '/cloud-ai/run', '/cloud-ai/grant']) {
    assert.equal((await handler({ path, httpMethod: 'POST', headers: { authorization: 'Bearer alice-token' } })).statusCode, 404)
  }
})

test('HTTP submits, polls and downloads without leaking private fields; ownership is checked', async () => {
  const f = await fixture(); await f.purchase()
  const handler = createCloudHandler({ service: f.service, enabled: true })
  const headers = { authorization: 'Bearer alice-token' }
  const response = await handler({ path: '/cloud-ai/jobs', httpMethod: 'POST', headers, body: JSON.stringify(await f.request()) })
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.equal(/referenceId|consentId|fingerprint|refText|Hello/.test(response.body), false)
  const { id } = JSON.parse(response.body)
  await f.service.runJob(id)
  assert.equal((await handler({ path: `/cloud-ai/jobs/${id}`, httpMethod: 'GET', headers })).statusCode, 200)
  const audio = await handler({ path: `/cloud-ai/jobs/${id}/audio`, httpMethod: 'GET', headers })
  assert.equal(audio.headers['Content-Type'], 'audio/wav'); assert.equal(audio.isBase64Encoded, true)
  assert.equal((await handler({ path: `/cloud-ai/jobs/${id}/audio`, httpMethod: 'GET', headers: { authorization: 'Bearer bob-token' } })).statusCode, 404)
})

test('HTTP bounds input and redacts unexpected backend errors', async () => {
  const f = await fixture(), handler = createCloudHandler({ service: f.service, enabled: true })
  const event = { path: '/cloud-ai/jobs', httpMethod: 'POST', headers: { authorization: 'Bearer alice-token' } }
  assert.equal((await handler({ ...event, body: '{' })).statusCode, 400)
  assert.equal((await handler({ ...event, body: 'x'.repeat(4097) })).statusCode, 413)
  assert.equal((await handler({ ...event, body: '{}', isBase64Encoded: true })).statusCode, 413)
  const broken = createCloudHandler({ enabled: true, service: { balance() { throw new Error('secret-key/private-voice.wav') } } })
  const response = await broken({ ...event, path: '/cloud-ai/balance', httpMethod: 'GET' })
  assert.equal(response.statusCode, 503); assert.equal(response.body, '{"error":"cloud_unavailable"}')
})

test('verified HTTP scopes and ownership use the server identity and terminal cancellation cannot refund', async () => {
  const f = await fixture(), accountId = randomUUID(), other = randomUUID(), idempotencyKey = randomUUID()
  await f.purchase(accountId, 1)
  const input = { ...await f.request('verified', accountId), idempotencyKey }
  let tokenCalls = 0
  const service = createCloudService({ ...f.dependencies, authenticate() { tokenCalls++ } })
  const handle = createVerifiedCloudHandler({ service, enabled: true })
  const identity = { accountId, scopes: ['cloud-ai:generate'] }
  const jobs = { path: '/cloud-ai/jobs', httpMethod: 'POST', headers: { authorization: 'Bearer bob-token' } }
  assert.equal((await handle(jobs)).statusCode, 401)
  for (const path of ['/cloud-ai/jobs','/cloud-ai/references','/cloud-ai/references/sample']) {
    const denied = await handle({ ...jobs, path }, { accountId, scopes: [] })
    assert.equal(denied.statusCode, 403)
    assert.deepEqual(JSON.parse(denied.body), { error: 'cloud_access_denied' })
  }
  assert.deepEqual(JSON.parse((await handle({ ...jobs, body: 'x'.repeat(4097) }, identity)).body), { error: 'body_too_large' })
  const created = await handle({ ...jobs, body: JSON.stringify({ ...input, accountId: other }) }, identity)
  assert.equal(created.statusCode, 200)
  const { id } = JSON.parse(created.body)
  const lookup = { path: '/cloud-ai/jobs', httpMethod: 'GET', queryStringParameters: { idempotencyKey } }
  assert.equal(JSON.parse((await handle(lookup, identity)).body).id, id)
  assert.equal((await handle(lookup, { ...identity, accountId: other })).statusCode, 404)
  await service.runJob(id)
  const before = (await handle(lookup, identity)).body
  const cancelled = await handle({ path: `/cloud-ai/jobs/${id}`, httpMethod: 'DELETE' }, identity)
  assert.equal(cancelled.body, before)
  assert.equal(JSON.parse(cancelled.body).chargedCredits, 1)
  assert.deepEqual(f.repository.snapshot().ledger.filter(e => e.jobId === id).map(e => e.kind), ['reserve','capture'])
  assert.equal(tokenCalls, 0)
})

test('account deletion returns 202 and does not require generation scope', async () => {
  const accountId = randomUUID(), requestId = randomUUID()
  const service = { forVerifiedAccount(id) {
    assert.equal(id, accountId)
    return { requestAccountDeletion: async () => ({ requestId, state: 'requested', retained: ['ledger','purchase','consent'] }) }
  } }
  const handle = createVerifiedCloudHandler({ service, enabled: true })
  const result = await handle({ path: '/cloud-ai/account/data', httpMethod: 'DELETE' }, { accountId, scopes: [] })
  assert.equal(result.statusCode, 202)
  assert.deepEqual(JSON.parse(result.body), { requestId, state: 'requested', retained: ['ledger','purchase','consent'] })
})

test('verified route table and response fields conform to contract v1.4', async () => {
  const id=randomUUID(), key=randomUUID(), accountId=randomUUID(), input={consentVersion:'v1.2',speakerAttestation:true}
  const queued={id,status:'queued',createdAt:10,updatedAt:20,reservedCredits:1,chargedCredits:0}
  const terminal={...queued,status:'succeeded',updatedAt:30,reservedCredits:0,chargedCredits:1,outputExpiresAt:300}
  const operations={
    balance:()=>({available:3,reserved:1}),
    recordConsent:value=>{assert.deepEqual(value,input);return {consentId:id,expiresAt:90,private:'hidden'}},
    revokeConsent:value=>assert.equal(value,id),
    authorizeReference:()=>({referenceId:id,expiresAt:80,consentId:'hidden'}),
    stageReference:(value,bytes)=>{assert.equal(value,id);assert.deepEqual(bytes,Buffer.from('data'))},
    releaseUnclaimed:value=>assert.equal(value,id),
    createJob:()=>({...queued,writeId:'hidden'}),
    getJob:()=>({...queued,error:'provider_detail_secret'}),
    findJob:value=>{assert.equal(value,key);return terminal},
    cancelJob:()=>terminal,
    readOutput:()=>Buffer.from('test'),
    requestAccountDeletion:()=>({requestId:id,state:'requested',retained:['ledger','purchase','consent']}),
  }
  const handle=createVerifiedCloudHandler({enabled:true,service:{forVerifiedAccount(owner){
    assert.equal(owner,accountId)
    return operations
  }}})
  const routes=[
    ['GET','/balance',{},false,200,{available:3,reserved:1}],
    ['POST','/consents',{body:JSON.stringify(input)},false,200,{consentId:id,expiresAt:90}],
    ['DELETE',`/consents/${id}`,{},false,200,{revoked:true}],
    ['POST','/references',{body:'{}'},true,200,{referenceId:id,uploadExpiresAt:80}],
    ['POST',`/references/${id}`,{body:'ZGF0YQ==',isBase64Encoded:true},true,200,{staged:true}],
    ['DELETE',`/references/${id}`,{},true,200,{released:true}],
    ['POST','/jobs',{body:JSON.stringify({idempotencyKey:key})},true,200,queued],
    ['GET',`/jobs/${id}`,{},true,200,{...queued,error:'cloud_unavailable'}],
    ['GET','/jobs',{queryStringParameters:{idempotencyKey:key}},true,200,terminal],
    ['DELETE',`/jobs/${id}`,{},true,200,terminal],
    ['GET',`/jobs/${id}/audio`,{},true,200,Buffer.from('test')],
    ['DELETE','/account/data',{},false,202,{requestId:id,state:'requested',retained:['ledger','purchase','consent']}],
  ]
  for(const [httpMethod,path,fields,scoped,status,expected] of routes){
    const event={httpMethod,path:'/cloud-ai'+path,...fields}
    if(scoped)assert.equal((await handle(event,{accountId,scopes:[]})).statusCode,403)
    const result=await handle(event,{accountId,scopes:scoped?['cloud-ai:generate']:[]})
    assert.equal(result.statusCode,status,`${httpMethod} ${path}`)
    assert.equal(result.headers['Cache-Control'],'no-store')
    assert.equal(result.headers['X-Content-Type-Options'],'nosniff')
    if(Buffer.isBuffer(expected)){
      assert.equal(result.headers['Content-Type'],'audio/wav')
      assert.equal(result.headers['Content-Length'],String(expected.length))
      assert.deepEqual(Buffer.from(result.body,'base64'),expected)
    }else{
      assert.equal(result.headers['Content-Type'],'application/json')
      assert.deepEqual(JSON.parse(result.body),expected)
      assert.equal(result.headers['Retry-After'],expected.status==='queued'?'1':undefined)
    }
  }
  const oversized=await handle({httpMethod:'POST',path:'/cloud-ai/consents',body:'x'.repeat(1025)},{accountId,scopes:[]})
  assert.equal(oversized.statusCode,413)
  assert.deepEqual(JSON.parse(oversized.body),{error:'body_too_large'})
})

test('verified errors use only contract statuses and codes with Retry-After on 429', async () => {
  const identity={accountId:randomUUID(),scopes:[]}
  const examples=[
    ['invalid_request',400,'invalid_body'],['verified_permission_required',403,'consent_required'],
    ['consent_revoked',403,'consent_revoked'],['database_unavailable',503,'cloud_unavailable'],
    ['storage_timeout',503,'storage_unavailable'],['rate_limited',429,'rate_limited'],
    ['concurrency_limited',429,'rate_limited'],['private_backend_error',503,'cloud_unavailable'],
  ]
  for(const [internal,status,expected] of examples){
    const retryAfter=internal==='rate_limited'?17:undefined
    const service={forVerifiedAccount:()=>({balance(){throw new CloudError(internal,418,retryAfter)}})}
    const response=await createVerifiedCloudHandler({service,enabled:true})({httpMethod:'GET',path:'/cloud-ai/balance'},identity)
    assert.equal(response.statusCode,status)
    assert.deepEqual(JSON.parse(response.body),{error:expected})
    assert.equal(response.headers['Retry-After'],status===429?String(retryAfter??1):undefined)
  }
})
