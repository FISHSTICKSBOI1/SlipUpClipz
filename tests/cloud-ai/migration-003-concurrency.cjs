'use strict'

// Run only against a fresh, separately initialized and disposable cluster.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mkdirSync, readFileSync, realpathSync } = require('node:fs')
const { resolve, basename } = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { fork, execFileSync } = require('node:child_process')
const { Client, Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { migrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
const { createControllerRepository } = require('../../netlify/lib/cloud-ai/pg/controller-repository.cjs')
const { createController, createChannel } = require('../../netlify/lib/cloud-ai/provider/controller.cjs')
const { createWorkerSupervisor } = require('../../netlify/lib/cloud-ai/provider/supervisor.cjs')
const { digest, PROFILE_DIGEST } = require('../../netlify/lib/cloud-ai/provider/profile.cjs')
const { MODEL } = require('../../netlify/lib/cloud-ai/service.cjs')
const { wav } = require('./fixtures.cjs')
const { randomBytes, randomUUID } = require('node:crypto')
const { python, launcherCredentials } = require('./windows-launcher-fixture.cjs')

const [port, directory] = process.argv.slice(2)
assert.match(basename(directory), /^slipupclipz-003-test-[0-9a-f]{32}$/)
assert.ok(Number(port) >= 49152 && Number(port) <= 65535)
const options = { host: '127.0.0.1', port: Number(port), database: 'postgres',
  user: 'scratch_admin', ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 8000 }
const clients = [new Client(options), new Client(options), new Client(options)]
const [admin, first, second] = clients
const sql = readFileSync(resolve(__dirname, '../../db/cloud-ai/reference-migrations/003_private_references.sql'), 'utf8')
const history = [...migrationFiles(), { version: '003_private_references.sql', sql,
  checksum: createHash('sha256').update(sql).digest('hex') }]

async function apply(file) {
  const { rows } = await admin.query('SELECT checksum FROM cloud_ai.schema_migrations WHERE version=$1', [file.version])
  if (rows.length) {
    assert.equal(rows[0].checksum, file.checksum, 'migration history checksum mismatch')
    return false
  }
  await admin.query(file.sql)
  await admin.query('INSERT INTO cloud_ai.schema_migrations(version,checksum) VALUES ($1,$2)', [file.version, file.checksum])
  return true
}

const token = suffix => '10000000-0000-4000-8000-' + String(suffix).padStart(12, '0')
const finish = (client, suffix) => client.query(
  'SELECT cloud_ai.finish_reference_upload($1,$2,$3,48044,1000) AS ok',
  ['ref-' + suffix, 'owner', token(suffix)]).then(result => result.rows[0].ok)

async function supply(suffix, seconds) {
  await admin.query(`INSERT INTO cloud_ai.consents VALUES ($1,'owner',repeat('a',64),'voice-cloning',
    'verified','synthetic',clock_timestamp()+interval '2 minutes')`, ['consent-' + suffix])
  await admin.query("INSERT INTO cloud_ai.reference_consent_scopes VALUES ($1,repeat('b',64))", ['consent-' + suffix])
  await admin.query(`INSERT INTO cloud_ai.reference_uploads
    (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at)
    SELECT $1,'owner',$2,repeat('a',64),repeat('b',64),$3,due,due
    FROM (SELECT clock_timestamp()+$4::int*interval '1 second' AS due) clock`,
  ['ref-' + suffix, 'consent-' + suffix, token(suffix), seconds])
  await admin.query("UPDATE cloud_ai.reference_uploads SET state='writing' WHERE reference_id=$1", ['ref-' + suffix])
}

async function blocked() {
  for (let i = 0; i < 100; i++) {
    const { rows } = await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS count', [second.processID])
    if (rows[0].count > 0) return
    await pause(20)
  }
  assert.fail('Second session did not reach the lock')
}

async function main() {
  await Promise.all(clients.map(client => client.connect()))
  for (const client of clients) {
    const { rows: [identity] } = await client.query(`SELECT current_setting('data_directory') AS path,
      current_user AS role, inet_server_port() AS port, host(inet_server_addr()) AS host`)
    assert.equal(realpathSync(identity.path), realpathSync(directory))
    assert.equal(identity.role, 'scratch_admin')
    assert.equal(identity.host, '127.0.0.1')
    assert.equal(identity.port, Number(port))
  }
  assert.equal((await admin.query("SELECT to_regnamespace('cloud_ai') AS schema")).rows[0].schema, null)
  await admin.query(`BEGIN; CREATE ROLE cloud_ai_migrator; CREATE ROLE cloud_ai_app;
    CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator;
    GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app; SET ROLE cloud_ai_migrator;
    CREATE TABLE cloud_ai.schema_migrations(version text PRIMARY KEY, checksum text NOT NULL)`)
  for (const file of history.slice(0, 2)) assert.equal(await apply(file), true)
  await admin.query("INSERT INTO cloud_ai.accounts(account_id,balance) VALUES ('owner',5)")
  await admin.query('SAVEPOINT before_003')
  assert.equal(await apply(history[2]), true)
  await admin.query('ROLLBACK TO before_003')
  assert.equal((await admin.query("SELECT to_regclass('cloud_ai.reference_uploads') AS table")).rows[0].table, null)
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM cloud_ai.schema_migrations')).rows[0].n, 2)
  assert.equal(await apply(history[2]), true)
  for (const file of history) assert.equal(await apply(file), false)
  await assert.rejects(apply({ ...history[2], checksum: '0'.repeat(64) }), /checksum mismatch/)
  assert.equal((await admin.query("SELECT balance FROM cloud_ai.accounts WHERE account_id='owner'")).rows[0].balance, '5')
  await admin.query('COMMIT')
  await first.query('SET ROLE cloud_ai_app')
  await second.query('SET ROLE cloud_ai_app')

  await supply(1, 60)
  await first.query('BEGIN')
  assert.equal(await finish(first, 1), true)
  let pending = finish(second, 1)
  await blocked()
  await first.query('COMMIT')
  assert.equal(await pending, false)
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM cloud_ai.media_references WHERE reference_id='ref-1'")).rows[0].n, 1)

  await supply(2, 60)
  await admin.query("BEGIN; UPDATE cloud_ai.consents SET status='revoked' WHERE consent_id='consent-2'")
  pending = finish(second, 2)
  await blocked()
  await admin.query('COMMIT')
  assert.equal(await pending, false)

  await supply(3, 3)
  await admin.query("BEGIN; SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id='ref-3' FOR UPDATE")
  pending = finish(second, 3)
  await blocked()
  await admin.query("SELECT pg_sleep(GREATEST(0, EXTRACT(epoch FROM ((SELECT expires_at FROM cloud_ai.reference_uploads WHERE reference_id='ref-3')-clock_timestamp()))))")
  await admin.query('COMMIT')
  assert.equal(await pending, false)
  console.log('Passed migration history, checksum mismatch, rollback, replay, balance preservation, concurrent finalization, revocation, and expiry behind a lock')
  await supervisorRestart()
  await customerTransaction()
  if(process.env.CLOUD_AI_TEST_OPENSSL)await hostGenerations()
  else console.log('Skipped durable host enrollment fixture (CLOUD_AI_TEST_OPENSSL absent)')
}

async function hostGenerations() {
  const {createWorkerGenerations}=require('../../netlify/lib/cloud-ai/pg/worker-generations.cjs')
  const hostSql=readFileSync(resolve(__dirname,'../../db/cloud-ai/host-migrations/004_worker_generations.sql'),'utf8')
  const file={version:'004_worker_generations.sql',sql:hostSql,checksum:digest(hostSql)}
  await admin.query('BEGIN; SET LOCAL ROLE cloud_ai_migrator; SAVEPOINT before_004')
  assert.equal(await apply(file),true)
  await admin.query('ROLLBACK TO before_004')
  assert.equal((await admin.query("SELECT to_regclass('cloud_ai.worker_generations') AS t")).rows[0].t,null)
  assert.equal(await apply(file),true)
  assert.equal(await apply(file),false)
  await admin.query('COMMIT')
  assert.equal((await admin.query("SELECT has_table_privilege('cloud_ai_app','cloud_ai.worker_certificates','SELECT') AS allowed")).rows[0].allowed,false)
  const makeCert=name=>{
    execFileSync(process.env.CLOUD_AI_TEST_OPENSSL,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
      '-nodes','-days','2','-subj','/CN='+name,'-addext','basicConstraints=critical,CA:FALSE',
      '-keyout',name+'.key','-out',name+'.pem'],{cwd:directory,stdio:'ignore',windowsHide:true,timeout:5000})
    return readFileSync(resolve(directory,name+'.pem'))
  }
  const independent=new Client(options)
  await independent.connect()
  try {
    const transaction=db=>async run=>{
      await db.query('BEGIN; SET LOCAL ROLE cloud_ai_migrator')
      try {const value=await run(db);await db.query('COMMIT');return value}
      catch(e){await db.query('ROLLBACK');throw e}
    }
    const key=randomBytes(32), clientKey=randomBytes(32)
    const registry=db=>createWorkerGenerations({transaction:transaction(db),resolveSecret:async()=>key})
    const generation=registry(admin), restarted=registry(independent)
    const workerId=randomUUID(), generationId=randomUUID(), bootId=randomUUID()
    const assignment={generationId,workerId,podId:'pod_synthetic_01',bootId}
    await generation.register(assignment)
    await assert.rejects(restarted.register({...assignment,generationId:randomUUID(),workerId:randomUUID()}),{code:'23505'})
    const enrollment={generationId,secretRef:'synthetic/key',expiresAt:Date.now()+60000}
    const pin=await generation.enroll({...enrollment,certificate:makeCert('first-host')})
    const makeController=db=>createController({clientKey,repository:createControllerRepository({
      transaction:transaction(db),workerGenerations:true}),
      authenticateWorker:async peer=>peer,verifyTermination:async()=>({receiptId:randomUUID()})})
    const firstController=makeController(admin), secondController=makeController(independent)
    const client=createChannel({controller:firstController,key:clientKey,role:'client'})
    const bind=(controller,credential)=>createChannel({role:'worker',key,controller:{
      exchange:(role,frame)=>controller.exchange(role,frame,credential)}})
    const original=await restarted.lookup(pin)
    const worker=bind(firstController,original)
    const job={jobId:randomUUID(),executionId:randomUUID()}, fingerprint='a'.repeat(64)
    await client('submit',job,{fingerprint,profileDigest:PROFILE_DIGEST})
    await assert.rejects(worker('claim',job,{workerId}),{code:'controller_invalid_submission'})
    const {epoch}=await worker('claim',job,{workerId,fingerprint})
    assert.equal((await client('status',job)).hostGeneration,generationId)
    await assert.rejects(worker('start',job,{workerId,epoch:randomUUID()}),{code:'controller_stale_authorization'})
    const rotated=await restarted.enroll({...enrollment,certificate:makeCert('rotated-host'),replacesPin:pin})
    assert.equal(await generation.lookup(pin),null)
    await assert.rejects(worker('start',job,{workerId,epoch}),{code:'controller_authentication'})
    const resumed=bind(secondController,await generation.lookup(rotated))
    assert.equal((await resumed('start',job,{workerId,epoch})).state,'running')
    const launch={...job,workerId,epoch,fingerprint,hostGeneration:generationId}
    assert.equal(await restarted.authorizeLaunch(launch),true)
    assert.equal(await restarted.authorizeLaunch({...launch,fingerprint:'b'.repeat(64)}),false)
    assert.equal(await restarted.authorizeLaunch({...launch,hostGeneration:randomUUID()}),false)
    await assert.rejects(resumed('start',job,{workerId,epoch}),{code:'controller_stale_authorization'})
    await client('cancel',job)
    assert.equal(await restarted.authorizeLaunch(launch),false)
    assert.equal((await client('status',job)).state,'running')
    await generation.invalidate(generationId)
    assert.equal(await restarted.lookup(rotated),null)
    await assert.rejects(resumed('finish',job,{workerId,epoch,state:'failed'}),{code:'controller_authentication'})
    await assert.rejects(restarted.enroll({...enrollment,certificate:makeCert('invalidated-host')}),{code:'controller_authentication'})
    const replacement={...assignment,generationId:randomUUID(),workerId:randomUUID(),bootId:randomUUID()}
    await restarted.register(replacement)
    const replacementPin=await generation.enroll({...enrollment,generationId:replacement.generationId,
      certificate:makeCert('replacement-host')})
    const successor=bind(secondController,await restarted.lookup(replacementPin))
    const next={jobId:randomUUID(),executionId:randomUUID()}
    await client('submit',next,{fingerprint,profileDigest:PROFILE_DIGEST})
    await assert.rejects(successor('claim',next,{workerId:replacement.workerId,fingerprint}),{code:'controller_capacity'})
    assert.equal((await client('status',job)).state,'running')
    console.log('Passed 004 rollback/replay, durable enrollment, rotation, cancellation, stale credentials, and occupancy across PostgreSQL sessions')
  } finally {await independent.end()}
}

function workerChannels(db, workerId, verifyTermination) {
  const clientKey=randomBytes(32), key=randomBytes(32)
  const repository=createControllerRepository({async transaction(run){
    await db.query('BEGIN')
    try { const value=await run(db);await db.query('COMMIT');return value }
    catch(error){await db.query('ROLLBACK');throw error}
  }})
  const controller=createController({repository,clientKey,verifyTermination,
    authenticateWorker:async()=>({id:workerId,key,expiresAt:Date.now()+30000})})
  return {client:createChannel({controller,key:clientKey,role:'client'}),
    worker:createChannel({controller,key,role:'worker'})}
}

async function customerTransaction() {
  assert.ok(python,'Windows and existing Python required for real process-tree fixture')
  const {createCloudService}=require('../../netlify/lib/cloud-ai/service.cjs')
  const {createPostgresRepository}=require('../../netlify/lib/cloud-ai/pg/repository.cjs')
  const {createLocalLauncher}=require('../../netlify/lib/cloud-ai/provider/local-launcher.cjs')
  const {createLocalAudioBroker,createBrokerOutputMedia}=require('../../netlify/lib/cloud-ai/private-audio-local.cjs')
  const {createSyntheticVault,createControlledSimulationProvider}=require('../../netlify/lib/cloud-ai/provider/simulation-worker.cjs')
  const {requestDigest}=require('../../netlify/lib/cloud-ai/references.cjs')
  const scratch=resolve(directory,'synthetic-worker')
  mkdirSync(scratch)
  const workerId=randomUUID(), bytes=wav(), hash=digest(bytes), token='test-account-token'
  const assignment={text:'Synthetic customer output',refText:'Synthetic reference'}
  await admin.query(`INSERT INTO cloud_ai.consents VALUES ('customer-consent','owner',$1,'voice-cloning',
    'verified','synthetic',clock_timestamp()+interval '3 minutes')`,[hash])
  await admin.query("INSERT INTO cloud_ai.reference_consent_scopes VALUES ('customer-consent',$1)",[requestDigest(assignment)])
  // Test pool connects only to the already identity-checked scratch cluster.
  const pg=new Pool(options)
  const pool={on:()=>{},end:()=>pg.end(),async connect(){
    const c=await pg.connect()
    try{await c.query('SET ROLE cloud_ai_app');return c}catch(e){c.release(true);throw e}
  }}
  const repository=createPostgresRepository({config:{user:'cloud_ai_app',database:'slipupclipz_cloud_ai'},
    pool,privateReferences:true,confirmReferenceErasure:async({referenceId,writeId})=>
      (await admin.query('SELECT cloud_ai.confirm_reference_erasure($1,$2) AS ok',[referenceId,writeId])).rows[0].ok})
  const brokerConfig={filename:resolve(scratch,'audio.sqlite'),key:randomBytes(32),
    async authorize(operation,b){
      if(b.owner!=='owner')return false
      if(b.referenceId){
        const {rows:[row]}=await admin.query('SELECT account_id,write_id,state FROM cloud_ai.reference_uploads WHERE reference_id=$1',[b.referenceId])
        return row?.account_id===b.owner&&row.write_id===b.writeId&&
          (operation==='put'?row.state==='writing':operation==='read'?row.state==='claimed':row.state==='claimed'||row.state==='retired')
      }
      const {rows:[row]}=await admin.query(`SELECT j.account_id,j.status,j.output_pending,w.write_id,w.state
        FROM cloud_ai.jobs j JOIN cloud_ai.job_writes w USING(job_id) WHERE j.job_id=$1`,[b.jobId])
      return row?.account_id===b.owner&&row.write_id===b.writeId&&
        (operation==='put'?row.status==='running'&&row.state==='pending':
          operation==='read'?row.status==='succeeded'&&row.state==='closed':row.output_pending===true)
    }}
  let broker=createLocalAudioBroker(brokerConfig)
  const launcher=createLocalLauncher({...launcherCredentials(),directory:scratch,executable:process.execPath,
    args:['-e',`process.stdout.write(require(${JSON.stringify(require.resolve('./fixtures.cjs'))}).wav())`],
    async authorize(operation,b){
      const {rows:[row]}=await admin.query(`SELECT job_id,worker_id,epoch,state,fingerprint
        FROM cloud_ai.controller_executions WHERE execution_id=$1`,[b.executionId])
      return row?.job_id===b.jobId&&row.worker_id===workerId&&b.workerId===workerId&&row.epoch===b.epoch&&
        row.state==='running'&&(operation!=='launch'||b.fingerprint===row.fingerprint)
    }})
  const {client,worker:exchange}=workerChannels(admin,workerId,launcher.verifyTermination)
  let loseFinish=true, finishReceipt
  const channel=async(operation,identity,payload)=>{
    const reply=await exchange(operation,identity,payload)
    if(operation==='finish'&&loseFinish){
      loseFinish=false
      finishReceipt=reply
      throw Error('synthetic finish acknowledgement loss')
    }
    return reply
  }
  let launches=0
  function serviceWith(repo=repository){
    let service
    const readReference=input=>service.readReferenceForExecution(input)
    const worker=createWorkerSupervisor({workerId,channel,readReference,runtime:{
      async run(binding){launches++;return (await launcher.launch({...binding,input:Buffer.from('{}')})).wav},
      stopAndFence:launcher.stopAndFence,
    }})
    const provider=createControlledSimulationProvider({client,worker,readReference,vault:createSyntheticVault({key:randomBytes(32)})})
    service=createCloudService({repository:repo,provider,referenceStorage:broker,media:createBrokerOutputMedia(broker),
      authenticate:async value=>value===token&&{subject:'owner',cloudAllowed:true,expiresAt:Date.now()+10000},
      policy:{storageTimeoutMs:1000}})
    return service
  }
  try {
    let service=serviceWith()
    const reference=await service.authorizeReference(token,{consentId:'customer-consent',sha256:hash,requestDigest:requestDigest(assignment)})
    await service.stageReference(token,reference.referenceId,bytes)
    const input={...assignment,referenceId:reference.referenceId,consentId:'customer-consent',idempotencyKey:'customer-transaction'}
    const [job,replay]=await Promise.all([service.createJob(token,input),service.createJob(token,input)])
    assert.equal(replay.id,job.id)
    assert.equal((await service.balance(token)).reserved,1)
    await assert.rejects(service.readOutput(token,job.id),{code:'output_unavailable'})
    await service.runJob(job.id)
    assert.equal((await service.getJob(token,job.id)).status,'succeeded')
    const signed=JSON.parse(readFileSync(resolve(scratch,finishReceipt.executionId+'.exit'),'utf8'))
    assert.equal(finishReceipt.receiptId,signed.row.receiptId)
    assert.equal(signed.row.active,0)
    broker.close()
    broker=createLocalAudioBroker(brokerConfig)
    service=serviceWith()
    await service.runJob(job.id)
    assert.deepEqual(await service.readOutput(token,job.id),bytes)
    await assert.rejects(service.readOutput('incorrect-token',job.id),{code:'unauthenticated'})
    const {rows:[old]}=await admin.query("SELECT state FROM cloud_ai.reference_uploads WHERE reference_id=$1",[reference.referenceId])
    assert.equal(old.state,'deleted')
    const {rows:[ledger]}=await admin.query(`SELECT count(*) FILTER (WHERE kind='capture')::int AS captures,
       count(*) FILTER (WHERE kind='reserve')::int AS holds FROM cloud_ai.ledger_entries WHERE job_id=$1`,[job.id])
    assert.deepEqual(ledger,{captures:1,holds:1})
    assert.equal(launches,1)
    await admin.query("UPDATE cloud_ai.consents SET status='revoked' WHERE consent_id='customer-consent'")
    await service.sweep()
    await service.sweep()
    await assert.rejects(service.readOutput(token,job.id),{code:'output_unavailable'})
    assert.equal((await admin.query('SELECT output_pending FROM cloud_ai.jobs WHERE job_id=$1',[job.id])).rows[0].output_pending,false)
    assert.equal((await admin.query("SELECT has_table_privilege('cloud_ai_app','cloud_ai.ledger_entries','UPDATE') AS allowed")).rows[0].allowed,false)
    await admin.query(`INSERT INTO cloud_ai.consents VALUES ('interrupted-consent','owner',$1,'voice-cloning',
      'verified','synthetic',clock_timestamp()+interval '3 minutes')`,[hash])
    await admin.query("INSERT INTO cloud_ai.reference_consent_scopes VALUES ('interrupted-consent',$1)",[requestDigest(assignment)])
    const interrupted=serviceWith({...repository,async settle(){throw Error('synthetic backend outage')}})
    const secondRef=await interrupted.authorizeReference(token,{consentId:'interrupted-consent',sha256:hash,
      requestDigest:requestDigest(assignment)})
    await interrupted.stageReference(token,secondRef.referenceId,bytes)
    const secondJob=await interrupted.createJob(token,{...assignment,referenceId:secondRef.referenceId,
      consentId:'interrupted-consent',idempotencyKey:'interrupted-transaction'})
    await assert.rejects(interrupted.runJob(secondJob.id),/synthetic backend outage/)
    const write=await repository.get({id:secondJob.id})
    assert.equal(write.writeState,'closed')
    const target={jobId:secondJob.id,owner:'owner',writeId:write.writeId,objectKey:write.objectKey}
    broker.close()
    broker=createLocalAudioBroker(brokerConfig)
    service=serviceWith()
    await assert.rejects(service.readOutput(token,secondJob.id),{code:'output_unavailable'})
    await pause(1100)
    await service.sweep()
    await service.sweep()
    await service.runJob(secondJob.id)
    assert.deepEqual(await service.balance(token),{available:4,reserved:0})
    const {rows:[interruptedLedger]}=await admin.query(`SELECT count(*) FILTER (WHERE kind='capture')::int AS captures,
       count(*) FILTER (WHERE kind='release')::int AS releases FROM cloud_ai.ledger_entries WHERE job_id=$1`,[secondJob.id])
    assert.deepEqual(interruptedLedger,{captures:0,releases:1})
    assert.equal((await admin.query('SELECT output_pending FROM cloud_ai.jobs WHERE job_id=$1',[secondJob.id])).rows[0].output_pending,false)
    assert.equal(launches,2)
    // The fixture policy denies read after settlement failed even with the exact write identity.
    await assert.rejects(broker.read(target),{code:'storage_forbidden'})
    const lost={jobId:randomUUID(),executionId:randomUUID(),owner:'owner',text:'No worker should start.',
      refText:'Synthetic sample.',referenceSha256:hash,language:'English',model:MODEL,deadline:Date.now()+10000}
    const fingerprint=digest(JSON.stringify([lost.owner,lost.referenceSha256,lost.text,lost.refText]))
    await client('submit',lost,{profileDigest:PROFILE_DIGEST,fingerprint})
    const recovery=createWorkerSupervisor({workerId,readReference:async()=>bytes,runtime:{
      async run(){assert.fail('lost start acknowledgement must not launch the worker')},stopAndFence:launcher.stopAndFence,
    },async channel(operation,identity,payload){
      const reply=await exchange(operation,identity,payload)
      if(operation==='start')throw Error('synthetic start acknowledgement loss')
      return reply
    }})
    await assert.rejects(recovery.run(lost),/synthetic start acknowledgement loss/)
    const {state,epoch}=await client('status',lost)
    assert.equal(state,'running')
    const competitor={jobId:randomUUID(),executionId:randomUUID()}
    await client('submit',competitor,{profileDigest:PROFILE_DIGEST,fingerprint})
    await assert.rejects(exchange('claim',competitor,{workerId,fingerprint}),{code:'controller_capacity'})
    const {receipt}=await recovery.recover(lost)
    assert.equal(receipt.state,'failed')
    assert.equal((await recovery.recover(lost)).receipt.receiptId,receipt.receiptId)
    await assert.rejects(launcher.launch({...lost,workerId,epoch,fingerprint,input:Buffer.from('{}')}),
      {code:'controller_authentication'})
    assert.equal((await exchange('claim',competitor,{workerId,fingerprint})).state,'authorized')
    await client('cancel',competitor)
    console.log('Passed lost start acknowledgement, occupied capacity, durable recovery and delayed launch denial')
    console.log('Passed storage-before-settlement interruption with PostgreSQL hold restoration and orphan cleanup')
    console.log('Passed synthetic customer transaction with PostgreSQL, Windows Job Object, lost finish acknowledgement, encrypted broker, capture, retrieval and cleanup')
  } finally {broker.close();await repository.close()}
}

function workerProcess(mode, assignment, workerId) {
  return new Promise((resolve, reject)=>{
    const child=fork(__filename,[port,directory,mode],{stdio:['ignore','inherit','inherit','ipc'],timeout:12000})
    let report
    child.once('message',message=>{report=message})
    child.once('error',reject)
    child.once('exit',(code,signal)=>{
      if (mode==='crash' && code===73) return resolve()
      if (code===0 && report) return resolve(report)
      reject(Error(`scratch supervisor child failed (${code ?? signal})`))
    })
    child.send({assignment,workerId})
  })
}

async function supervisorRestart() {
  const workerId=randomUUID(), {client}=workerChannels(admin,workerId)
  const assignment={jobId:randomUUID(),executionId:randomUUID(),owner:'owner',
    text:'Synthetic line.',refText:'Synthetic sample.',referenceSha256:digest(wav()),
    deadline:Date.now()+12000,language:'English',model:MODEL}
  await client('submit',assignment,{profileDigest:PROFILE_DIGEST,
    fingerprint:digest(JSON.stringify([assignment.owner,assignment.referenceSha256,assignment.text,assignment.refText]))})
  await workerProcess('crash',assignment,workerId)
  const pending=await client('status',assignment)
  assert.equal(pending.state,'running')
  assert.equal(pending.owner,workerId)
  const uncertain=await workerProcess('uncertain',assignment,workerId)
  assert.equal(uncertain.error,'controller_termination_unverified')
  assert.equal((await client('status',assignment)).state,'running')
  const result=await workerProcess('recover',assignment,workerId)
  assert.equal(result.state,'failed')
  assert.equal(result.epoch,pending.epoch)
  const recovered=await workerProcess('recover',assignment,workerId)
  assert.deepEqual(recovered,result)
  assert.equal((await client('status',assignment)).receiptId,result.receiptId)
  console.log('Passed supervisor process crash, persistent occupancy, recovery and durable receipt replay')
}

async function child(mode,{assignment,workerId}) {
  const db=new Client(options)
  await db.connect()
  try {
    const {rows:[identity]}=await db.query("SELECT current_setting('data_directory') AS path, current_user AS role")
    assert.equal(realpathSync(identity.path),realpathSync(directory))
    assert.equal(identity.role,'scratch_admin')
    await db.query('SET ROLE cloud_ai_migrator')
    const {worker:channel}=workerChannels(db,workerId)
    const supervisor=createWorkerSupervisor({workerId,channel,readReference:async()=>wav(),runtime:{
      async run(){if(mode==='crash')process.exit(73);throw Error('recovery tried to launch')},
      async stopAndFence(binding){return {...binding,exited:mode==='recover',fenced:mode==='recover'}},
    }})
    if(mode==='crash')throw Error(await supervisor.run(assignment))
    try {
      const {receipt}=await supervisor.recover(assignment)
      process.send({state:receipt.state,epoch:receipt.epoch,receiptId:receipt.receiptId})
    } catch(error) { process.send({error:error.code}) }
  } finally { await db.end() }
}

if (process.argv[4]) process.once('message',message=>child(process.argv[4],message)
  .catch(error=>{console.error(error);process.exitCode=1}).finally(()=>process.disconnect()))
else main().catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => Promise.allSettled(clients.map(client => client.end())))
