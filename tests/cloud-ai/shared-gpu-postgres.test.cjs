'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve, basename } = require('node:path')
const { createConnection, createServer } = require('node:net')
const { once } = require('node:events')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')

const bin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
test('disposable PostgreSQL serializes shared startup, batches jobs, and keeps consent and settlement fenced',
  { skip: !bin, timeout: 90000 }, async t => {
    const { Client, Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
    const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')
    const { createCloudService } = require('../../netlify/lib/cloud-ai/service.cjs')
    const { requestDigest } = require('../../netlify/lib/cloud-ai/references.cjs')
    const { createSharedGpuSimulation } = require('./shared-gpu-simulation.cjs')
    const { createPrivateReferenceStore } = require('./private-reference-store.cjs')
    const { fixture, wav } = require('./fixtures.cjs')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-cloud-shared-test-'))
    const data = join(root, 'data')
    const run = (name, args, stdio = 'pipe') => execFileSync(join(resolve(bin), name + suffix), args,
      { stdio, windowsHide: true, timeout: 25000 })
    const listener = createServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const { port } = listener.address()
    await new Promise(done => listener.close(done))
    const database = 'slipupclipz_cloud_ai'
    const connection = { host: '127.0.0.1', port, user: 'cloud_test_bootstrap', ssl: false }
    let started = false, admin, setup, runtime, cancelRuntime, controllerPool
    try {
      run('initdb', ['-A', 'trust', '-U', connection.user, '-D', data])
      run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'], 'ignore')
      started = true
      admin = new Client({ ...connection, database: 'postgres' })
      await admin.connect()
      const { rows: [server] } = await admin.query('SHOW data_directory')
      assert.equal(realpathSync(server.data_directory), realpathSync(data))
      await admin.query(`CREATE ROLE cloud_ai_migrator NOLOGIN; CREATE ROLE cloud_ai_app LOGIN;
        CREATE ROLE cloud_ai_gpu_controller LOGIN NOINHERIT CONNECTION LIMIT 2;
        CREATE ROLE cloud_ai_enroller LOGIN NOINHERIT;
        CREATE ROLE cloud_ai_broker LOGIN NOINHERIT`)
      await admin.query('CREATE DATABASE slipupclipz_cloud_ai')
      setup = new Client({ ...connection, database })
      await setup.connect()
      await setup.query('CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator; GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app')
      await setup.query('BEGIN; SET LOCAL ROLE cloud_ai_migrator')
      for (const file of ['migrations/001_cloud_ai.sql', 'controller-migrations/002_controller.sql',
        'reference-migrations/003_private_references.sql', 'host-migrations/004_worker_generations.sql',
        'shared-gpu-migrations/005_shared_gpu.sql']) {
        await setup.query(readFileSync(join(__dirname, '../../db/cloud-ai', file), 'utf8'))
      }
      const { rows: [originalGrants] } = await setup.query(`SELECT
        has_column_privilege('cloud_ai_app', 'cloud_ai.shared_gpu', 'state', 'UPDATE') AS raw_state_update`)
      assert.equal(originalGrants.raw_state_update, true)
      await setup.query(readFileSync(join(__dirname,
        '../../db/cloud-ai/shared-gpu-migrations/006_shared_gpu_controller_grants.sql'), 'utf8'))
      await setup.query(readFileSync(join(__dirname,
        '../../db/cloud-ai/shared-gpu-migrations/007_pilot_service_grants.sql'), 'utf8'))
      await setup.query('COMMIT')
      const config = { ...connection, database, user: 'cloud_ai_app', password: '' }
      const controllerConfig = { ...config, user: 'cloud_ai_gpu_controller' }
      controllerPool = new Pool({ ...controllerConfig, max: 2 })
      const settings = { config, privateReferences: true, sharedGpu: true, sharedGpuControllerPool: controllerPool }
      runtime = createPostgresRepository(settings)
      cancelRuntime = createPostgresRepository(settings)
      const { media } = await fixture()
      const storage = createPrivateReferenceStore()
      const provider = createSharedGpuSimulation({ now: Date.now,
        async generate(request) { return service.readReferenceForExecution({ ...request, sha256: request.referenceSha256 }) } })
      const options = { media, provider, referenceStorage: storage,
        sharedGpu: { gpuClass: 'synthetic', hourlyMicros: 440000, dailyBudgetMicros: 1000000 },
        async authenticate(token) {
          return ['alice','bob'].includes(token) && { subject: token, expiresAt: Date.now()+60000, cloudAllowed:true }
        } }
      const service = createCloudService({ ...options, repository: runtime })
      const competitor = createCloudService({ ...options, repository: cancelRuntime })
      await setup.query("INSERT INTO cloud_ai.accounts(account_id,balance) VALUES ('alice',4),('bob',4)")
      await Promise.all([service.requestCapacity('alice'),competitor.requestCapacity('bob')])
      assert.equal(provider.starts.length, 1)
      provider.phase.set(provider.starts[0], { phase: 'ready' })
      await service.reconcileCapacity()
      async function submit(account, sample) {
        const audio = wav()
        audio.writeInt16LE(sample, 44)
        const sha = createHash('sha256').update(audio).digest('hex')
        const input = { consentId: 'consent-' + account, text: 'Synthetic prompt ' + account,
          refText: 'Synthetic reference ' + account, idempotencyKey: 'request-' + account }
        const digest = requestDigest(input)
        await setup.query(`INSERT INTO cloud_ai.consents
          (consent_id, account_id, reference_sha256, scope, status, evidence_id, expires_at)
          VALUES($1,$2,$3,'voice-cloning','verified','test-evidence',clock_timestamp()+interval '1 hour')`,
          [input.consentId,account,sha])
        await setup.query('INSERT INTO cloud_ai.reference_consent_scopes VALUES ($1,$2)',[input.consentId,digest])
        const grant = await service.authorizeReference(account,{consentId:input.consentId,sha256:sha,requestDigest:digest})
        await service.stageReference(account,grant.referenceId,audio)
        return { audio, job: await service.createJob(account,{...input,referenceId:grant.referenceId}) }
      }
      const alice = await submit('alice', 42), bob = await submit('bob', 84)
      await Promise.all([service.workOnce(),competitor.workOnce()])
      assert.equal(provider.batches.length,1)
      assert.equal(provider.batches[0].length,2)
      assert.deepEqual(await service.readOutput('alice',alice.job.id),alice.audio)
      assert.deepEqual(await service.readOutput('bob',bob.job.id),bob.audio)
      await assert.rejects(service.readOutput('alice',bob.job.id), {code:'job_not_found'})
      assert.deepEqual(await service.balance('bob'), {available:3,reserved:0})
      const {rows:[counts]} = await setup.query(`SELECT count(*) FILTER(WHERE kind='capture')::int AS captures,
        count(*) FILTER(WHERE kind='reserve')::int AS reserves FROM cloud_ai.ledger_entries`)
      assert.deepEqual(counts, {captures:2,reserves:2})
      await service.emergencyStop()
      await competitor.reconcileCapacity()
      assert.deepEqual(await competitor.capacityStatus('bob'), {phase:'disabled'})
      await t.test('pilot enrollment permit uses independent roles and one durable exact-instance consume', async () => {
        const { createPilotPermitAuthorizer, createPilotPermitConsumer } =
          require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-permits.cjs')
        await setup.query('BEGIN; SET LOCAL ROLE cloud_ai_migrator')
        try {
          await setup.query(readFileSync(join(__dirname,
            '../../db/cloud-ai/shared-gpu-migrations/008_pilot_enrollment_permits.sql'), 'utf8'))
          await setup.query('COMMIT')
        } catch (failure) { await setup.query('ROLLBACK'); throw failure }

        const enroller = new Pool({ ...connection, database, user: 'cloud_ai_enroller', max: 2 })
        const app = new Client(config)
        const transaction = pool => async action => {
          const client = await pool.connect()
          try {
            await client.query('BEGIN')
            const result = await action(client)
            await client.query('COMMIT')
            return result
          } catch (failure) { await client.query('ROLLBACK'); throw failure }
          finally { client.release() }
        }
        const approve = createPilotPermitAuthorizer(transaction(controllerPool))
        const consume = () => createPilotPermitConsumer(transaction(enroller))
        const hash = bytes => createHash('sha256').update(bytes).digest('hex')
        const keySha256 = hash('approved independent key'), evidenceSha256 = hash('first verified evidence')
        const { rows: [{ state: original }] } = await setup.query('SELECT state FROM cloud_ai.shared_gpu')
        async function activate({ invalidate = false } = {}) {
          const binding = { organization: 'slipupclipz', project: 'default', leaseId: randomUUID(),
            groupId: randomUUID(), instanceId: randomUUID(), generationId: randomUUID(), deadline: Date.now() + 120_000 }
          await enroller.query(`INSERT INTO cloud_ai.worker_generations(generation_id,worker_id,pod_id,boot_id)
            VALUES($1,$2,$3,$4)`, [binding.generationId,randomUUID(),binding.instanceId,randomUUID()])
          await setup.query('UPDATE cloud_ai.shared_gpu SET state=$1', [{ spent: {}, disabled: false,
            lease: { id: binding.leaseId, phase: 'initializing', deadline: binding.deadline,
              startupDeadline: binding.deadline - 1000 },
            saladPilot: { consumed: true, binding } }])
          if (invalidate) await enroller.query('UPDATE cloud_ai.worker_generations SET invalidated_at=clock_timestamp() WHERE generation_id=$1',
            [binding.generationId])
          return binding
        }
        const future = () => Date.now() + 45_000
        try {
          await app.connect()
          const binding = await activate()
          const ids = [binding.leaseId,binding.groupId,binding.instanceId,binding.generationId,binding.deadline]
          const authorization = 'SELECT cloud_ai.authorize_pilot_enrollment($1,$2,$3,$4,$5,$6,$7)'
          const redemption = 'SELECT cloud_ai.consume_pilot_enrollment($1,$2,$3,$4,$5,$6,$7,$8,$9)'
          const nonce = await approve({ binding, keySha256 })
          const input = { binding, keySha256, nonceSha256: hash(nonce), evidenceSha256, validUntil: future() }
          await assert.rejects(approve({ binding, keySha256 }), {code:'pilot_enrollment_denied'})
          await assert.rejects(enroller.query(authorization,[...ids,keySha256,hash('different nonce')]),{code:'42501'})
          for (const port of [app,controllerPool]) await assert.rejects(port.query(redemption,
            [...ids,keySha256,input.nonceSha256,evidenceSha256,new Date(future())]),{code:'42501'})
          for (const port of [app,enroller,controllerPool]) await assert.rejects(port.query(
            'SELECT * FROM cloud_ai.pilot_enrollment_permits'),{code:'42501'})
          assert.equal(await consume()({ ...input, keySha256: hash('arbitrary new key') }),false)
          assert.equal(await consume()({ ...input, validUntil: Date.now()-1 }),false)
          assert.equal(await consume()({ ...input, binding: { ...binding, instanceId: randomUUID() } }),false)
          assert.equal(await consume()({ ...input, binding: { ...binding, deadline: binding.deadline + 1 } }),false)
          assert.equal(await consume()({ ...input, nonceSha256: hash('wrong nonce') }),false)
          assert.deepEqual((await Promise.all([consume()(input),consume()(input)])).sort(),[false,true])
          assert.equal(await consume()(input),false)
          const second = await activate()
          const secondNonce = await approve({ binding: second, keySha256 })
          const secondInput = { ...input, binding: second, nonceSha256: hash(secondNonce), validUntil: future() }
          assert.equal(await consume()(secondInput),false)
          await setup.query("UPDATE cloud_ai.shared_gpu SET state=jsonb_set(state,'{disabled}','true')")
          assert.equal(await consume()({ ...secondInput, evidenceSha256: hash('other verified evidence') }),false)
          const revoked = await activate({ invalidate: true })
          await assert.rejects(approve({ binding: revoked, keySha256 }),{code:'pilot_enrollment_denied'})
          const expiring = await activate()
          const expiringNonce = await approve({ binding: expiring, keySha256 })
          await setup.query('UPDATE cloud_ai.pilot_enrollment_permits SET expires_at=clock_timestamp() WHERE lease_id=$1',
            [expiring.leaseId])
          assert.equal(await consume()({ ...input, binding: expiring, nonceSha256: hash(expiringNonce),
            evidenceSha256: hash('third verified evidence'), validUntil: future() }),false)
          const { rows: [{ count }] } = await setup.query(`SELECT count(*)::int AS count FROM cloud_ai.pilot_enrollment_permits
            WHERE consumed_at IS NOT NULL AND evidence_sha256=$1`,[evidenceSha256])
          assert.equal(count,1)
        } finally {
          await setup.query('UPDATE cloud_ai.shared_gpu SET state=$1',[original])
          await Promise.all([app.end(),enroller.end()])
        }
      })
      await setup.query('BEGIN; SET LOCAL ROLE cloud_ai_migrator')
      try {
        await setup.query(readFileSync(join(__dirname,
          '../../db/cloud-ai/shared-gpu-migrations/009_synthetic_pilot_receipts.sql'), 'utf8'))
        await setup.query('COMMIT')
      } catch (failure) { await setup.query('ROLLBACK'); throw failure }
      const openssl = process.env.CLOUD_AI_TEST_OPENSSL
      for (const syntheticOnly of [false,true]) await t.test(syntheticOnly ?
        'isolated synthetic fixtures complete through mTLS with a distinct exit receipt and test credit' :
        'two fenced jobs share one worker through a raw TCP relay and capture one credit each',
        { skip: !openssl }, async () => {
          const { createWorkerGenerations } = require('../../netlify/lib/cloud-ai/pg/worker-generations.cjs')
          const { createControllerRepository } = require('../../netlify/lib/cloud-ai/pg/controller-repository.cjs')
          const { createHostedPilotServer } = require('../../netlify/lib/cloud-ai/hosted-pilot-server.cjs')
          const { createPilotWorker } = require('../../netlify/lib/cloud-ai/provider/hosted-pilot.cjs')
          const { createWorkerTlsTransport } = require('../../netlify/lib/cloud-ai/provider/worker-tls.cjs')
          const { createPilotMedia } = require('../../netlify/lib/cloud-ai/pilot-media.cjs')
          // Reset only the synthetic lifecycle fixture. Keep its financial ledger.
          await setup.query(`UPDATE cloud_ai.shared_gpu SET state='{"spent":{},"lease":null,"disabled":false}'`)
          const enrollmentPool = new Pool({ ...connection, database, user:'cloud_ai_enroller', max: 1 })
          const brokerPool = new Pool({ ...connection, database, user:'cloud_ai_broker', max: 2 })
          const transaction = pool => async action => {
            const client = await pool.connect()
            try {
              await client.query('BEGIN')
              const result = await action(client)
              await client.query('COMMIT')
              return result
            } catch (error) { await client.query('ROLLBACK'); throw error }
            finally { client.release() }
          }
          function certificate(name, ext) {
            execFileSync(openssl, ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
              '-nodes','-days','1','-subj','/CN='+name,'-addext',ext,'-addext','basicConstraints=critical,CA:FALSE',
              '-keyout',name+'.key','-out',name+'.pem'], { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 5000 })
            return { cert: readFileSync(join(root,name+'.pem')), key: readFileSync(join(root,name+'.key')) }
          }
          const identities = { server: certificate('pilot-server','subjectAltName=IP:127.0.0.1'),
            worker: certificate('pilot-worker','extendedKeyUsage=clientAuth') }
          const workerKey = Buffer.alloc(32, 7)
          const enrollment = createWorkerGenerations({ transaction:transaction(enrollmentPool), resolveSecret: async () => workerKey })
          const registry = createWorkerGenerations({ transaction:transaction(controllerPool), resolveSecret: async () => workerKey })
          const workerId = randomUUID(), generationId = randomUUID(), instance = randomUUID()
          const probe = { exec: { command: ['/fixture-probe'] } }
          const target = { organization: 'slipupclipz', project: 'default', group: syntheticOnly ?
            'slipupclipz-cloud-desktop-synthetic-fixture' : 'slipupclipz-cloud-desktop-fixture',
            id: randomUUID(), image: 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:'+'a'.repeat(64),
            gpuClass: 'a5db5c50-cbcb-4596-ae80-6a0c8090d80f', hourlyMicros: 200000, priority: 'high',
            command: ['/fixture-worker'], startup_probe: probe, readiness_probe: probe, liveness_probe: probe }
          const group = { id: target.id, name: target.group, organization_name: 'slipupclipz', project_name: 'default',
            priority: 'high', autostart_policy: false, restart_policy: 'never', replicas: 1, pending_change: false,
            startup_probe: probe, readiness_probe: probe, liveness_probe: probe,
            container: { image: target.image, command: target.command, image_caching: true,
              resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass] } },
            current_state: { status: 'stopped', instance_status_counts: {
              allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0,
            } } }
          const { publicKey } = generateKeyPairSync('ed25519')
          const sample = [wav(),wav(1800)], output = [wav(1200),wav(2200)]
          const fixtureInputs = [0,1].map(i => ({ text:'Pilot prompt '+i,refText:'Pilot reference '+i,
            consentId:`consent-hosted-${syntheticOnly?'synthetic':'strict'}-${i}`, idempotencyKey:'hosted-'+i }))
          let eligibleAccounts = ['alice','bob'], tokens = eligibleAccounts, authenticate = options.authenticate, syntheticPolicy
          if (syntheticOnly) {
            const {createAuth0PilotVerifier,issuer,audience,scope} = require('../../netlify/lib/cloud-ai/pilot-auth.cjs')
            const {createSyntheticPilotPolicy} = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
            const dependencyRoot = process.env.CLOUD_AI_PILOT_DEPENDENCIES ?? join(__dirname,'../../netlify/lib/cloud-ai')
            const jose = await import(pathToFileURL(createRequire(join(dependencyRoot,'package.json')).resolve('jose')).href)
            const pair = await jose.generateKeyPair('RS256',{extractable:true})
            const jwk = await jose.exportJWK(pair.publicKey)
            jwk.kid = 'synthetic-pilot-fixture'
            const subjects = ['auth0|fixture-a','auth0|fixture-b'], clientId = 'syntheticHostedNativeClient'
            const identity = await createAuth0PilotVerifier({clientId,subjects,jwks:{keys:[jwk]},jose})
            authenticate = identity.authenticate
            eligibleAccounts = identity.accounts
            tokens = await Promise.all(subjects.map(subject => new jose.SignJWT({iss:issuer,aud:audience,sub:subject,
              azp:clientId,scope,permissions:[scope]}).setProtectedHeader({alg:'RS256',typ:'JWT',kid:jwk.kid})
              .setIssuedAt().setExpirationTime('5m').sign(pair.privateKey)))
            for (const owner of eligibleAccounts) await setup.query('INSERT INTO cloud_ai.accounts(account_id,balance) VALUES ($1,2)',[owner])
            syntheticPolicy = createSyntheticPilotPolicy({ deployment:'isolated-synthetic-pilot', target,
              fixtures:eligibleAccounts.map((owner,i)=>({owner,referenceSha256:createHash('sha256').update(sample[i]).digest('hex'),
                promptDigest:requestDigest(fixtureInputs[i])})) })
          }
          const broker = createPilotMedia({ filename: join(root, syntheticOnly ? 'cloud-ai-synthetic-pilot.sqlite' : 'pilot-audio.sqlite'),
            key: Buffer.alloc(32, 8), query:brokerPool.query.bind(brokerPool), syntheticPolicy })
          const pilotRuntime = createPostgresRepository({ ...settings, confirmReferenceErasure:broker.confirmReferenceErasure })
          let pilot, relay, fence, starts = 0, work, pilotJob, pilotOwner
          try {
            await enrollment.register({generationId,workerId,podId:instance,bootId:randomUUID()})
            await enrollment.enroll({generationId,certificate:identities.worker.cert,secretRef:'fixture-key',
              expiresAt:Date.now()+120000})
            const config = { repository: pilotRuntime, controllerTransaction: transaction(controllerPool), workerRegistry: registry,
              workerTls: { ...identities.server, ca: identities.worker.cert }, controllerKey: Buffer.alloc(32,9),
              watchdog: { armIsCurrent: async () => true, readRetirement: async () => null, watchdogPublicKey: publicKey },
              ...(syntheticOnly ? { syntheticOnly,syntheticPolicy,verifySyntheticExit: binding =>
                binding.epoch === fence?.epoch && binding.executionId === fence.executionId && { ...binding,
                  kind:'synthetic-direct-process-v1', receiptId:randomUUID(), exitCode:0, exited:true, launchFenced:true }
              } : {verifyTermination: binding => binding.epoch === fence?.epoch && binding.executionId === fence.executionId
                ? { receiptId: randomUUID() } : false}),
              storage: broker, target, saladKey: 'fixture', eligibleAccounts, authenticate,
              async send(url, {method}) {
                if (method === 'POST') {
                  assert(url.endsWith('/start'))
                  starts++
                  group.current_state.status = 'running'
                  group.current_state.instance_status_counts.running_count = 1
                  return new Response(null, { status: 202 })
                }
                return url.endsWith('/instances') ? Response.json({ instances: starts ?
                  [{ id: instance, state: 'running', ready: true, started: true }] : [] }) : Response.json(group)
              },
            }
            if (syntheticOnly) {
              for (const changes of [{syntheticOnly:false},{syntheticOnly:'true'},{syntheticPolicy:undefined},
                {authenticate:async()=>null},{eligibleAccounts:['alice']},{verifySyntheticExit:undefined},
                {storage:{...broker}},{target:{...target,id:randomUUID()}},{verifyTermination:()=>true}]) {
                assert.throws(()=>createHostedPilotServer({...config,...changes}),/invalid_synthetic_pilot_configuration/)
              }
              assert.throws(()=>createHostedPilotServer({...config,syntheticOnly:false,syntheticPolicy:undefined,
                verifySyntheticExit:undefined,verifyTermination:()=>false,target:{...target,group:'slipupclipz-cloud-desktop-fixture'}}),
              /invalid_synthetic_pilot_configuration/)
            }
            pilot = createHostedPilotServer(config)
            await once(pilot.server.listen(0,'127.0.0.1'),'listening')
            // Model a raw TCP tunnel. The controller itself must still see the
            // original peer certificate and enforce the worker inventory pin.
            relay = createServer(peer => {
              const upstream = createConnection({ host:'127.0.0.1', port:pilot.server.address().port })
              peer.on('error',()=>upstream.destroy())
              upstream.on('error',()=>peer.destroy())
              peer.on('close',()=>upstream.destroy())
              upstream.on('close',()=>peer.destroy())
              peer.pipe(upstream).pipe(peer)
            })
            await once(relay.listen(0,'127.0.0.1'),'listening')
            const origin='https://127.0.0.1:'+relay.address().port
            const transport = createWorkerTlsTransport({ origin, tls:{...identities.worker, ca:identities.server.cert} })
            const unregistered = createWorkerTlsTransport({ origin, tls:{...identities.server, ca:identities.server.cert} })
            await assert.rejects(unregistered.pilot('assignment'),{code:'controller_transport_unavailable'})
            const worker = createPilotWorker({transport,key:workerKey,workerId,runtime:{
              async run({ owner, reference }) {
                const i=eligibleAccounts.indexOf(owner)
                assert.deepEqual(reference,sample[i]); return output[i]
              },
              async stopAndFence(binding) { fence=binding; return {...binding,exited:true,fenced:true} },
            }})
            const cloud=pilot.service
            const before=await cloud.balance(tokens[0])
            await assert.rejects(cloud.requestCapacity('unknown'),{code:'unauthenticated'})
            await cloud.requestCapacity(tokens[0])
            await cloud.reconcileCapacity()
            assert.equal((await cloud.capacityStatus(tokens[0])).phase,'ready')
            assert.deepEqual(await cloud.balance(tokens[0]),before)
            const executions = new Set()
            for (const i of [0,1]) {
              const owner=eligibleAccounts[i], token=tokens[i], other=tokens[1-i]
              const credits=await cloud.balance(token)
              const input=fixtureInputs[i]
              const digest=requestDigest(input)
              const sha=createHash('sha256').update(sample[i]).digest('hex')
              await setup.query(`INSERT INTO cloud_ai.consents
                (consent_id,account_id,reference_sha256,scope,status,evidence_id,expires_at)
                VALUES($1,$2,$3,'voice-cloning','verified','test-evidence',clock_timestamp()+interval '1 hour')`,[input.consentId,owner,sha])
              await setup.query('INSERT INTO cloud_ai.reference_consent_scopes VALUES ($1,$2)',[input.consentId,digest])
              const grant={consentId:input.consentId,sha256:sha,requestDigest:digest}
              if (syntheticOnly) {
                for (const changes of [{sha256:'0'.repeat(64)},{requestDigest:'0'.repeat(64)}]) {
                  await assert.rejects(cloud.authorizeReference(token,{...grant,...changes}),{code:'synthetic_fixture_denied'})
                }
                await assert.rejects(cloud.authorizeReference(other,grant),{code:'synthetic_fixture_denied'})
              }
              const ref=await cloud.authorizeReference(token,grant)
              if (syntheticOnly) {
                await assert.rejects(cloud.stageReference(token,ref.referenceId,sample[1-i]),{code:'synthetic_fixture_denied'})
                await assert.rejects(cloud.stageReference(other,ref.referenceId,sample[i]),{code:'synthetic_fixture_denied'})
              }
              await cloud.stageReference(token,ref.referenceId,sample[i])
              if (syntheticOnly) {
                for (const changes of [{text:'Unapproved prompt'},{refText:'Unapproved transcript'}]) {
                  await assert.rejects(cloud.createJob(token,{...input,referenceId:ref.referenceId,...changes}),
                    {code:'synthetic_fixture_denied'})
                }
                assert.deepEqual(await cloud.balance(token),credits)
              }
              const job=await cloud.createJob(token,{...input,referenceId:ref.referenceId})
              pilotJob=job.id
              pilotOwner=token
              work=cloud.workOnce()
              void work.catch(()=>{})
              let performed=false
              for(let attempt=0;attempt<100&&!performed;attempt++){
                performed=await worker.poll()
                if(!performed)await new Promise(resolve=>setTimeout(resolve,20))
              }
              assert.equal(performed,true)
              await work
              assert.deepEqual(await cloud.readOutput(token,job.id),output[i])
              await assert.rejects(cloud.readOutput(other,job.id),{code:'job_not_found'})
              assert.deepEqual(await cloud.balance(token),{available:credits.available-1,reserved:0})
              const {rows:[receipt]}=await setup.query(`SELECT execution_id, completion_evidence->'attestation'->>'kind' AS kind,
                (SELECT count(*)::int FROM cloud_ai.ledger_entries WHERE kind='capture' AND job_id=$1) AS captures
                FROM cloud_ai.job_executions WHERE job_id=$1`,[job.id])
              assert.equal(receipt.kind,syntheticOnly?'synthetic-pilot':'supervised-pilot')
              assert.equal(receipt.captures,1)
              const {rows:[controllerReceipt]} = await setup.query(`SELECT pilot_receipt_kind FROM cloud_ai.controller_executions
                WHERE execution_id=$1`,[receipt.execution_id])
              assert.equal(controllerReceipt.pilot_receipt_kind,receipt.kind)
              const wrongScope=createControllerRepository({transaction:transaction(controllerPool),workerGenerations:true,
                syntheticOnly:!syntheticOnly})
              await assert.rejects(wrongScope.apply({operation:'status',requestId:randomUUID(),jobId:job.id,
                executionId:receipt.execution_id,expiresAt:Date.now()+5000}),{code:'controller_receipt_scope'})
              await assert.rejects(controllerPool.query('UPDATE cloud_ai.controller_executions SET pilot_receipt_kind=$1 WHERE execution_id=$2',
                [syntheticOnly?'supervised-pilot':'synthetic-pilot',receipt.execution_id]),{code:'42501'})
              const {rows:[reference]}=await setup.query('SELECT state FROM cloud_ai.reference_uploads WHERE reference_id=$1',[ref.referenceId])
              assert.equal(reference.state,'deleted')
              executions.add(receipt.execution_id)
              assert.equal((await cloud.capacityStatus(token)).phase,'ready')
            }
            assert.equal(executions.size,2)
            assert.equal(starts,1)
          } finally {
            if (pilotJob) {
              const job = await pilot.service.getJob(pilotOwner,pilotJob).catch(()=>null)
              if (job?.status === 'running' || job?.status === 'queued') {
                await pilot.service.cancelJob(pilotOwner,pilotJob).catch(()=>{})
              }
            }
            await work?.catch(()=>{})
            if (relay?.listening) await new Promise(resolve => relay.close(resolve))
            if (pilot?.server?.listening) await new Promise(resolve => pilot.server.close(resolve))
            broker.close()
            await Promise.all([pilotRuntime.close(),enrollmentPool.end(),brokerPool.end()])
          }
        })
      const app = new Client(config), controller = new Client(controllerConfig)
      try {
        await app.connect()
        // Close the pooled connections before using a direct role probe at its connection limit.
        await controllerPool.end()
        controllerPool = null
        await controller.connect()
        await assert.rejects(app.query("UPDATE cloud_ai.shared_gpu SET state='{}'"), { code: '42501' })
        await assert.rejects(app.query('SET ROLE cloud_ai_gpu_controller'), { code: '42501' })
        await assert.rejects(app.query('DELETE FROM cloud_ai.shared_gpu'), { code: '42501' })
        await assert.rejects(app.query('UPDATE cloud_ai.shared_gpu SET singleton=false'), { code: '42501' })
        await assert.rejects(controller.query('SELECT account_id FROM cloud_ai.jobs'), { code: '42501' })
        await assert.rejects(controller.query('SELECT * FROM cloud_ai.ledger_entries'), { code: '42501' })
        await assert.rejects(controller.query('DELETE FROM cloud_ai.shared_gpu'), { code: '42501' })
        await assert.rejects(controller.query('CREATE TABLE cloud_ai.unapproved(id int)'), { code: '42501' })
      } finally { await app.end(); await controller.end() }
    } finally {
      for (const client of [runtime, cancelRuntime]) await client?.close()
      for (const client of [controllerPool, setup, admin]) await client?.end()
      if (started || existsSync(join(data, 'postmaster.pid'))) run('pg_ctl', ['-D',data,'-m','fast','-w','stop'], 'ignore')
      assert.match(basename(root), /^slipup-cloud-shared-test-/)
      rmSync(root,{recursive:true,force:true,maxRetries:2})
    }
  })
