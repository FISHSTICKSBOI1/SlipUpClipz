'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { loadProductionDatabaseConfig, runtimeConnectionConfig } = require('../../netlify/lib/cloud-ai/database-config.cjs')
const db = 'slipupclipz_cloud_ai'
const envFor = (host, port = 5432) => ({
  CLOUD_AI_DATABASE_URL: `postgresql://cloud_ai_app:test%40local@${host}:${port}/${db}`,
  CLOUD_AI_MIGRATION_DATABASE_URL: `postgresql://cloud_ai_migrator:test%40local@${host}:${port}/${db}`,
})

test('production manifest pins the ordered shared database migrations', () => {
  const { migrationFiles, productionMigrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
  const production = productionMigrationFiles()
  assert.deepEqual(production.map(f => f.version), [
    '001_cloud_ai.sql', '003_private_references.sql', '005_shared_gpu.sql', '006_shared_gpu_controller_grants.sql',
    '013_contract_v12.sql',
    '014_private_media.sql',
    '015_consent_contract.sql',
    '016_api_hardening.sql',
    '017_outbox_pull.sql',
    '018_outbox_receipts.sql',
    '019_outbox_consumer_failures.sql',
    '020_purchase_reversal_cap.sql',
  ])
  assert.equal(production[0].checksum, migrationFiles()[0].checksum)
})

test('production settings require verify-full off numeric loopback and constrain runtime settings offline', () => {
  const env = envFor('database.example.invalid')
  for (const purpose of ['runtime', 'migration']) {
    assert.throws(() => loadProductionDatabaseConfig(purpose, {
      env: { ...env, CLOUD_AI_DB_TLS: 'loopback-only' },
    }), /database_tls_required/)
    const config = loadProductionDatabaseConfig(purpose, { env })
    assert.equal(config.ssl.rejectUnauthorized, true)
    assert.equal(config.ssl.checkServerIdentity('wrong.example.invalid', {
      subjectaltname: 'DNS:database.example.invalid',
    }), undefined)
    assert.equal(config.ssl.checkServerIdentity('database.example.invalid', {
      subjectaltname: 'DNS:wrong.example.invalid',
    }).code, 'ERR_TLS_CERT_ALTNAME_INVALID')
    assert.doesNotMatch(JSON.stringify(config), /test@local|database.example/)
  }
  assert.throws(() => loadProductionDatabaseConfig('runtime', {
    env: { ...env, CLOUD_AI_DATABASE_URL: env.CLOUD_AI_DATABASE_URL + '?sslmode=disable' },
  }), { stage: 'production_config' })
  assert.throws(() => loadProductionDatabaseConfig('runtime', {
    env: { ...env, CLOUD_AI_DB_POOL_MAX: '0' },
  }), { stage: 'production_config' })
  assert.throws(() => runtimeConnectionConfig({ ...loadProductionDatabaseConfig('runtime', { env }),
    ssl: false }), /database_tls_required/)
  const runtime = loadProductionDatabaseConfig('runtime', {
    env: { ...env, CLOUD_AI_DB_POOL_MAX: '4', CLOUD_AI_DB_LOCK_MS: '2000' },
  })
  assert.equal(runtimeConnectionConfig(runtime).max, 4)
  assert.equal(runtimeConnectionConfig(runtime).transactionSettings.lock_timeout, 2000)
  assert.equal(runtime.options, undefined)
  assert.equal(runtime.statement_timeout, undefined)
  assert.equal(runtime.lock_timeout, undefined)
  assert.equal(runtime.idle_in_transaction_session_timeout, undefined)
  const client = new runtime.Client({ ...runtime, options: '-c search_path=public', statement_timeout: 15 })
  assert.deepEqual(Object.keys(client.getStartupConf()).sort(), ['application_name','database','user'])
})

const bin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
test('production migrations and ledger on disposable PostgreSQL 17', { skip: !bin, timeout: 180000 }, async t => {
  const { Client, Pool } = require('./pg-driver.cjs')
  const { migrateProduction, productionMigrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
  const { createPostgresRepository } = require('../../netlify/lib/cloud-ai/pg/repository.cjs')
  const { DEFAULT_POLICY } = require('../../netlify/lib/cloud-ai/service.cjs')
  const run = (name, args, stdio = 'pipe') => execFileSync(join(resolve(bin),
    name + (process.platform === 'win32' ? '.exe' : '')), args, { stdio, windowsHide: true, timeout: 25000 })
  assert.match(run('postgres', ['--version']).toString(), /PostgreSQL\) 17\./)
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-cloud-production-test-'))
  const data = join(root, 'data')
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise(done => listener.close(done))
  let started = false, primary, foreground, foregroundExited
  const clients = [], repos = []
  const open = async (user, database = db) => {
    const client = new Client({ host: '127.0.0.1', port, user, database, ssl: false, connectionTimeoutMillis: 5000 })
    clients.push(client)
    await client.connect()
    return client
  }
  try {
    run('initdb', ['-A', 'trust', '-U', 'cloud_test_bootstrap', '-D', data])
    if (process.platform === 'win32') {
      // pg_ctl start requires a restricted Windows token, unavailable in some sandboxes.
      const log = openSync(join(root, 'postgres.log'), 'w')
      try {
        foreground = spawn(join(resolve(bin), 'postgres.exe'), ['-D', data, '-h', '127.0.0.1', '-p', String(port)],
          { stdio: ['ignore', log, log], windowsHide: true })
        foregroundExited = new Promise(done => foreground.once('close', done))
        await once(foreground, 'spawn')
      } finally { closeSync(log) }
      started = true
      let listening = false
      for (let i = 0; i < 100 && foreground.exitCode === null && !listening; i++) {
        try { run('pg_isready', ['-h', '127.0.0.1', '-p', String(port)]); listening = true }
        catch { await new Promise(done => setTimeout(done, 50)) }
      }
      assert.ok(listening, readFileSync(join(root, 'postgres.log'), 'utf8'))
    } else try {
      run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${port}`, '-w', 'start'],
        ['ignore','ignore','inherit'])
    } catch (error) {
      try { run('pg_ctl', ['-D', data, 'status']); started = true } catch {}
      throw error
    }
    started = true
    const bootstrap = await open('cloud_test_bootstrap', 'postgres')
    assert.equal(realpathSync((await bootstrap.query('SHOW data_directory')).rows[0].data_directory), realpathSync(data))
    await bootstrap.query('CREATE DATABASE slipupclipz_cloud_ai')
    const admin = await open('cloud_test_bootstrap')
    await admin.query(readFileSync(join(__dirname, '../../db/cloud-ai/production-bootstrap.sql'), 'utf8'))
    const env = { ...envFor('127.0.0.1', port), CLOUD_AI_DB_TLS: 'loopback-only' }
    const versions = productionMigrationFiles().map(f => f.version)
    const migrator = await open('cloud_ai_migrator')
    await t.test('plan, advisory lock, idempotent concurrent apply, privileges, and drift refusal', async () => {
      assert.deepEqual(await migrateProduction({ env, plan: true }), { applied: [], pending: versions })
      assert.equal((await admin.query("SELECT to_regclass('cloud_ai.schema_migrations') AS history")).rows[0].history, null)
      await migrator.query('BEGIN; SELECT pg_advisory_xact_lock(724192, 2)')
      const attempts = Promise.all([migrateProduction({ env }), migrateProduction({ env })])
      // Wait for both contenders to reach the lock while the schema is still empty.
      let waiting
      for (let i = 0; i < 100 && waiting !== 2; i++) {
        waiting = (await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND classid=724192 AND objid=2 AND NOT granted")).rows[0].n
        if (waiting !== 2) await new Promise(done => setTimeout(done, 20))
      }
      await migrator.query('COMMIT')
      const results = await attempts
      assert.equal(waiting, 2)
      assert.deepEqual(results.sort((a, b) => b.length - a.length), [versions, []])
      assert.deepEqual(await migrateProduction({ env }), [])
      assert.deepEqual(await migrateProduction({ env, plan: true }), { applied: versions, pending: [] })
      const app = await open('cloud_ai_app')
      for (const sql of ['CREATE TABLE cloud_ai.forbidden(id int)', 'CREATE TABLE public.forbidden(id int)',
        'CREATE TEMP TABLE forbidden(id int)', 'ALTER TABLE cloud_ai.accounts ADD COLUMN forbidden int',
        'UPDATE cloud_ai.accounts SET auth0_subject=auth0_subject',
        'UPDATE cloud_ai.consents SET status=\'verified\'', 'UPDATE cloud_ai.consent_audit SET action=\'verified\'',
        'UPDATE cloud_ai.catalog_skus SET credits=5', 'UPDATE cloud_ai.shared_gpu SET state=state',
        'DELETE FROM cloud_ai.ledger_entries', 'SELECT * FROM cloud_ai.schema_migrations']) {
        await assert.rejects(app.query(sql), { code: '42501' })
      }
      await assert.rejects(migrator.query('CREATE TABLE public.forbidden(id int)'), { code: '42501' })
      const { rows: [original] } = await migrator.query('SELECT * FROM cloud_ai.schema_migrations ORDER BY version LIMIT 1')
      await migrator.query("UPDATE cloud_ai.schema_migrations SET checksum='changed' WHERE version=$1", [original.version])
      await assert.rejects(migrateProduction({ env }), /migration_history_mismatch/)
      await migrator.query('UPDATE cloud_ai.schema_migrations SET checksum=$1 WHERE version=$2', [original.checksum, original.version])
      await migrator.query("INSERT INTO cloud_ai.schema_migrations(version, checksum) VALUES ('002_unreviewed.sql','bad')")
      await assert.rejects(migrateProduction({ env, plan: true }), /migration_history_mismatch/)
      await migrator.query("DELETE FROM cloud_ai.schema_migrations WHERE version='002_unreviewed.sql'")
    })

    const config = loadProductionDatabaseConfig('runtime', { env })
    const at = Date.now()
    const mapping = { vendor: 'stripe', environment: 'test', applicationId: 'test-app', productId: 'one',
      currency: 'USD', quantity: 1, amountMinor: 100 }
    const owners=new Map(), disputes=new Map()
    const creditIntake = {
      resolveSku: ({ source, sku, purchaseEventId }) => source === 'stripe' && sku === 'one' ? {
        ...mapping, ...(disputes.has(purchaseEventId) && {originalPurchaseEventId:disputes.get(purchaseEventId)}),
      } : null,
      resolveReversal: ({ purchaseEventId, reason }) => {
        const win = reason === 'chargeback' && [...disputes].find(([, original]) => original === purchaseEventId)?.[0]
        return { ...mapping, owner: owners.get(purchaseEventId) ?? 'refundable', credits: 1, occurredAt: at,
          ...(win && { disputeId: win.slice('stripe:'.length, -':won'.length) }) }
      },
    }
    const repo = createPostgresRepository({ config, creditIntake })
    repos.push(repo)
    await migrator.query("INSERT INTO cloud_ai.catalog_skus VALUES ('stripe','test','test-app','one','USD',100,1,true)")
    const grant = (id, accountId) => repo.grantCredits({
      purchaseEventId:`stripe:${id}`, accountId, source: 'stripe', sku: 'one', credits: 1, occurredAt: at,
    })
    const reverse = (id, reason='refund') => repo.reverseGrant({ purchaseEventId:`stripe:${id}`, reason })
    const count = async sql => Number((await admin.query(sql)).rows[0].n)
    await t.test('grant and reversal are each applied once, including reversal before grant', async () => {
      assert.equal((await reverse('early')).duplicate, false)
      for (const id of ['early', 'raced']) {
        const [g1, g2, r1, r2] = await Promise.all([
          grant(id, 'refundable'), grant(id, 'refundable'), reverse(id), reverse(id),
        ])
        assert.equal(Number(!g1.duplicate) + Number(!g2.duplicate), 1)
        assert.equal(g1.grantId,g2.grantId)
        assert.equal(Number(!r1.duplicate) + Number(!r2.duplicate), id === 'early' ? 0 : 1)
        assert.equal(r1.reversalId,r2.reversalId)
        assert.deepEqual(await repo.balance({ owner: 'refundable' }), { available: 0, reserved: 0 })
      }
      for (const table of ['purchase_events', 'purchase_deliveries', 'purchase_reversals', 'reversal_applications']) {
        assert.equal(await count(`SELECT count(*) AS n FROM cloud_ai.${table}`), 2)
      }
      await assert.rejects(grant('raced', 'someone-else'), { code: 'purchase_conflict' })
    })
    await t.test('concurrent first sign-ins resolve one UUID per Auth0 subject', async () => {
      const ids=await Promise.all(Array.from({length:12},()=>repo.resolveAccount('auth0|parallel-first-login')))
      assert.equal(new Set(ids).size,1)
      assert.match(ids[0],/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
      assert.notEqual(await repo.resolveAccount('auth0|different-login'),ids[0])
    })
    const sha256 = 'a'.repeat(64)
    const policy = { ...DEFAULT_POLICY, maxActivePerAccount: 4 }
    await migrator.query('UPDATE cloud_ai.cloud_capacity SET max_active_per_account=4')
    const admission = async (owner, key, createdAt = at) => {
      const ref = { sha256, bytes: 48044, durationMs: 1000, version: 'synthetic-v1', expiresAt: createdAt + 60000 }
      const expires = new Date(ref.expiresAt)
      await migrator.query(`INSERT INTO cloud_ai.consents VALUES ($1,$2,$3,'voice-cloning','verified','synthetic',$4)`,
        [`consent-${key}`, owner, sha256, expires])
      await migrator.query('INSERT INTO cloud_ai.media_references VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)',
        [key, owner, sha256, ref.bytes, ref.durationMs, ref.version, expires])
      return { owner, ref, at: createdAt, policy, fingerprint: sha256, request: {
        key, referenceId: key, consentId: `consent-${key}`, text: 'Synthetic', refText: 'Synthetic',
      } }
    }
    let job
    await t.test('competing reservations, capture, release, and refund protect held credits', async () => {
      await grant('job-credit', 'refundable')
      const first = await admission('refundable', 'job-a')
      const second = await admission('refundable', 'job-b')
      const results = await Promise.allSettled([repo.admit(first), repo.admit(second)])
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
      assert.equal(results.find(r => r.status === 'rejected').reason.code, 'insufficient_credits')
      job = results.find(r => r.status === 'fulfilled').value
      const workerId = randomUUID()
      const running = await repo.claim({ id: job.id, workerId, policy, at })
      assert.equal(await repo.markDispatch({ id: job.id, executionId: running.executionId, workerId, at }), true)
      assert.equal(await repo.complete({ id: job.id, at, ack: {
        executionId: running.executionId, terminal: true, durable: true, fenced: true,
      } }), true)
      const write = await repo.beginWrite({ id: job.id, policy, at })
      await repo.closeWrite({ id: job.id, writeId: write.id, at })
      const [capture, release] = await Promise.all([
        repo.settle({ id: job.id, at, status: 'succeeded', writeId: write.id, outputExpiresAt: at + 60000 }),
        repo.settle({ id: job.id, at, status: 'cancelled' }),
        reverse('job-credit'),
      ])
      assert.equal(capture.status, release.status)
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.ledger_entries WHERE kind IN ('capture','release')"), 1)
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.ledger_entries WHERE kind='reserve'"), 1)
      assert.deepEqual(await repo.balance({ owner: 'refundable' }), { available: 0, reserved: 0 })
    })
    await t.test('exclusive outbox claim, lease recovery, stale ack, and completion', async () => {
      const workers = [randomUUID(), randomUUID(), randomUUID()]
      const claims = await Promise.all(workers.map(workerId => repo.claimOutbox({ workerId, at })))
      assert.equal(new Set(claims.filter(Boolean).map(c => c.id)).size, claims.filter(Boolean).length)
      const idx = claims.findIndex(c => c?.kind === 'dispatch')
      assert.ok(idx >= 0)
      const dispatch = claims[idx], recoverAt = at + 30001
      const rescuer = randomUUID()
      const recovered = []
      for (let i = 0; i < 4; i++) recovered.push(await repo.claimOutbox({ workerId: rescuer, at: recoverAt }))
      const retry = recovered.find(c => c?.id === dispatch.id)
      assert.ok(retry)
      await repo.finishOutbox({ ...dispatch, workerId: workers[idx], at: recoverAt, ok: true })
      const state = () => admin.query('SELECT completed,attempts FROM cloud_ai.outbox WHERE outbox_id=$1', [dispatch.id])
      assert.deepEqual((await state()).rows, [{ completed: false, attempts: 2 }])
      await repo.finishOutbox({ ...retry, workerId: rescuer, at: recoverAt, ok: true })
      await repo.finishOutbox({ ...retry, workerId: rescuer, at: recoverAt, ok: true })
      assert.deepEqual((await state()).rows, [{ completed: true, attempts: 2 }])
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.outbox WHERE kind='dispatch'"), 1)
    })
    await t.test('backend loss after reserve and outbox insert rolls back and retry succeeds', async () => {
      await grant('crash-credit', 'crash')
      const input = await admission('crash', 'crash-job')
      const pool = new Pool(config)
      const faultPool = {
        on: (...args) => pool.on(...args),
        end: () => pool.end(),
        async connect() {
          const connection = await pool.connect()
          return {
            on: connection.on.bind(connection),
            off: connection.off.bind(connection),
            async query(sql, args) {
              const result = await connection.query(sql, args)
              if (sql.startsWith('INSERT INTO cloud_ai.outbox')) {
                const disconnected = new Promise(done => connection.once('end', done))
                await admin.query('SELECT pg_terminate_backend($1)', [connection.processID])
                await disconnected
                throw new Error('synthetic_connection_loss')
              }
              return result
            },
            release: connection.release.bind(connection),
          }
        },
      }
      const faulted = createPostgresRepository({ config, pool: faultPool })
      repos.push(faulted)
      await assert.rejects(faulted.admit(input), { code: 'database_unavailable' })
      assert.deepEqual(await repo.balance({ owner: 'crash' }), { available: 1, reserved: 0 })
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.jobs WHERE account_id='crash'"), 0)
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.ledger_entries WHERE account_id='crash' AND kind='reserve'"), 0)
      const retried = await repo.admit(input)
      assert.equal((await repo.admit(input)).id, retried.id)
    })
    await t.test('account deletion is durable and idempotent and sweeps held credits without erasing purchase rows', async () => {
      const requests=await Promise.all(Array.from({length:4},()=>repo.requestAccountDeletion({owner:'crash',at})))
      assert.equal(new Set(requests.map(r=>r.requestId)).size,1)
      assert.equal(requests[0].state,'requested')
      assert.deepEqual(requests[0].retained,['ledger','purchase','consent'])
      await assert.rejects(repo.admit(await admission('crash','after-deletion')), {code:'cloud_access_denied'})
      await repo.sweep({at,workerId:randomUUID()})
      assert.deepEqual(await repo.balance({owner:'crash'}),{available:1,reserved:0})
      assert.equal(await count("SELECT count(*) AS n FROM cloud_ai.purchase_events WHERE account_id='crash'"),1)
    })
    await t.test('runtime media is encrypted, readable across instances, and erased with a permanent fence', async () => {
      const { createCloudAiRuntimeFromEnv } = require('../../netlify/lib/cloud-ai/runtime.cjs')
      const { digest } = require('../../netlify/lib/cloud-ai/reference-storage.cjs')
      const { wav } = require('./fixtures.cjs')
      const key=Buffer.alloc(32,73)
      const runtime=createCloudAiRuntimeFromEnv({...env,CLOUD_AI_MEDIA_KEY:key.toString('base64')})
      const reader=createPostgresRepository({config,mediaKey:key,privateReferences:true})
      repos.push(runtime,reader)
      const accountId=await runtime.resolveAccount('auth0|encrypted-media')
      const identity={accountId,scopes:['cloud-ai:generate']}
      const audio=wav(), mediaHash=digest(audio), requestHash='c'.repeat(64)
      await migrator.query(`INSERT INTO cloud_ai.consents VALUES ($1,$2,$3,'voice-cloning','verified','test',clock_timestamp()+interval '1 minute')`,
        ['encrypted-consent',accountId,mediaHash])
      await migrator.query('INSERT INTO cloud_ai.reference_consent_scopes VALUES($1,$2)', ['encrypted-consent',requestHash])
      const grant=await runtime.handleCloudAi({httpMethod:'POST',path:'/cloud-ai/references',
        body:JSON.stringify({consentId:'encrypted-consent',sha256:mediaHash,requestDigest:requestHash})},identity)
      assert.equal(grant.statusCode,200,grant.body)
      const {referenceId}=JSON.parse(grant.body)
      const uploadPath=`/cloud-ai/references/${referenceId}`
      const u=(await admin.query('SELECT write_id,expires_at FROM cloud_ai.reference_uploads WHERE reference_id=$1',[referenceId])).rows[0]
      const target={referenceId,owner:accountId,writeId:u.write_id,objectKey:`tmp/references/${referenceId}`}
      const otherId=await runtime.resolveAccount('auth0|other-encrypted-media')
      await assert.rejects(reader.privateAudio.fence({...target,owner:otherId}),{code:'storage_forbidden'})
      await assert.rejects(reader.privateAudio.fence({...target,writeId:randomUUID()}),{code:'storage_forbidden'})
      const stage=await runtime.handleCloudAi({httpMethod:'POST',path:uploadPath,
        body:audio.toString('base64'),isBase64Encoded:true},identity)
      assert.equal(stage.statusCode,200,stage.body)
      const stored=async ()=>(await admin.query('SELECT ciphertext,fence_id FROM cloud_ai.private_media_objects WHERE object_key=$1',
        [target.objectKey])).rows[0]
      const {ciphertext}=await stored()
      assert.equal(ciphertext.length,audio.length+28)
      assert.notDeepEqual(ciphertext.subarray(12,-16),audio)
      assert.deepEqual(await reader.privateAudio.read(target),audio)
      await assert.rejects(reader.privateAudio.read({...target,owner:randomUUID()}),{code:'output_unavailable'})
      await assert.rejects(reader.acknowledgeReference(target),{code:'reference_cleanup_unconfirmed'})
      const released=await runtime.handleCloudAi({httpMethod:'DELETE',path:uploadPath},identity)
      assert.equal(released.statusCode,200,released.body)
      const erased=await stored()
      assert.equal(erased.ciphertext,null)
      assert.ok(erased.fence_id)
      assert.equal((await admin.query('SELECT state FROM cloud_ai.reference_uploads WHERE reference_id=$1',[referenceId])).rows[0].state,'deleted')
      await assert.rejects(reader.privateAudio.read(target),{code:'output_unavailable'})
      await assert.rejects(reader.privateAudio.put(target,audio,{expiresAt:u.expires_at.getTime()}),{code:'storage_forbidden'})
      const job=await runtime.handleCloudAi({httpMethod:'POST',path:'/cloud-ai/jobs',
        body:JSON.stringify({idempotencyKey:randomUUID(),referenceId,consentId:'encrypted-consent',text:'test',refText:'test'})},identity)
      assert.equal(job.statusCode,503)
      assert.equal(await count(`SELECT count(*) AS n FROM cloud_ai.ledger_entries WHERE account_id='${accountId}'`),0)
    })
    await t.test('output bytes use the same encrypted store and expiry and erasure fences', async () => {
      const { createBrokerOutputMedia } = require('../../netlify/lib/cloud-ai/private-audio.cjs')
      const { wav } = require('./fixtures.cjs')
      const reader=createPostgresRepository({config,mediaKey:Buffer.alloc(32,74),privateReferences:true})
      repos.push(reader)
      const media=createBrokerOutputMedia(reader.privateAudio)
      await grant('synthetic-output-credit','synthetic-output')
      const outputJob=await repo.admit(await admission('synthetic-output','synthetic-output-job'))
      const workerId=randomUUID()
      const running=await repo.claim({id:outputJob.id,workerId,policy,at})
      assert.equal(await repo.markDispatch({id:outputJob.id,executionId:running.executionId,workerId,at}),true)
      assert.equal(await repo.complete({id:outputJob.id,at,ack:{
        executionId:running.executionId,terminal:true,durable:true,fenced:true,
      }}),true)
      const write=await repo.beginWrite({id:outputJob.id,policy,at})
      const target={owner:'synthetic-output',writeId:write.id,objectKey:write.objectKey}
      await assert.rejects(media.deleteOutput(outputJob.id,{...target,owner:'refundable'}),{code:'storage_forbidden'})
      const expiresAt=Date.now()+1000
      const audio=wav()
      assert.equal((await media.putOutput(outputJob.id,audio,expiresAt,target)).durable,true)
      assert.deepEqual(await media.readOutput(outputJob.id,target),audio)
      await new Promise(done=>setTimeout(done,Math.max(0,expiresAt-Date.now()+25)))
      await assert.rejects(media.readOutput(outputJob.id,target),{code:'output_unavailable'})
      await media.deleteOutput(outputJob.id,target)
      assert.equal(await count(`SELECT count(*) AS n FROM cloud_ai.private_media_objects WHERE write_id='${write.id}'
        AND ciphertext IS NULL AND fence_id IS NOT NULL`),1)
    })
    await t.test('verified consent routes bind one reference and revocation fences running jobs', async () => {
      const { createCloudAiRuntimeFromEnv }=require('../../netlify/lib/cloud-ai/runtime.cjs')
      const { requestDigest }=require('../../netlify/lib/cloud-ai/references.cjs')
      const { digest }=require('../../netlify/lib/cloud-ai/reference-storage.cjs')
      const { wav }=require('./fixtures.cjs')
      const key=Buffer.alloc(32,75)
      const runtime=createCloudAiRuntimeFromEnv({...env,CLOUD_AI_MEDIA_KEY:key.toString('base64')})
      const worker=createPostgresRepository({config,mediaKey:key,privateReferences:true})
      repos.push(runtime,worker)
      const owner=await runtime.resolveAccount('auth0|consent-owner'), other=await runtime.resolveAccount('auth0|consent-other')
      const auth={accountId:owner,scopes:[]}, generate={...auth,scopes:['cloud-ai:generate']}
      const call=(method,path,identity=auth,body,encoded=false)=>runtime.handleCloudAi({
        httpMethod:method,path:'/cloud-ai'+path,body,isBase64Encoded:encoded,
      },identity)
      const attest=JSON.stringify({consentVersion:'v1.2',speakerAttestation:true,accountId:other})
      const consentResponse=await call('POST','/consents',auth,attest)
      assert.equal(consentResponse.statusCode,200,consentResponse.body)
      const consent=JSON.parse(consentResponse.body)
      assert.ok(consent.expiresAt>Date.now())
      assert.equal((await call('POST','/consents',auth,JSON.stringify({consentVersion:'v1.2',speakerAttestation:false}))).statusCode,400)
      const revokePath=`/consents/${consent.consentId}`
      assert.equal((await call('DELETE',revokePath,{accountId:other,scopes:[]})).statusCode,404)
      const audio=wav(), sha=digest(audio), request={key:randomUUID(),consentId:consent.consentId,text:'test',refText:'synthetic'}
      const refDigest=requestDigest(request)
      const refBody=JSON.stringify({consentId:consent.consentId,sha256:sha,requestDigest:refDigest})
      const upload=await call('POST','/references',generate,refBody)
      assert.equal(upload.statusCode,200,upload.body)
      const {referenceId,uploadExpiresAt}=JSON.parse(upload.body)
      assert.ok(uploadExpiresAt>0&&uploadExpiresAt<=consent.expiresAt)
      assert.equal((await call('POST','/references',generate,refBody)).body,upload.body)
      const mismatch=await call('POST','/references',generate,JSON.stringify({consentId:consent.consentId,sha256:sha,requestDigest:'d'.repeat(64)}))
      assert.equal(mismatch.statusCode,403)
      assert.deepEqual(JSON.parse(mismatch.body),{error:'consent_required'})
      const staged=await call('POST',`/references/${referenceId}`,generate,audio.toString('base64'),true)
      assert.equal(staged.statusCode,200,staged.body)
      await grant('consent-job-credit',owner)
      const ref=await worker.inspectStagedReference({owner,referenceId})
      const submittedAt=Date.now()
      const submitted=await worker.admit({owner,ref,at:submittedAt,policy,fingerprint:sha,referenceRequestDigest:refDigest,
        request:{...request,referenceId}})
      assert.equal(submitted.updatedAt,submitted.createdAt)
      const workerId=randomUUID(), running=await worker.claim({id:submitted.id,workerId,policy,at:submittedAt})
      assert.equal(await worker.markDispatch({id:running.id,executionId:running.executionId,workerId,at:submittedAt}),true)
      const runningView=await worker.getOwned({owner,id:running.id})
      assert.equal(runningView.status,'running')
      assert.ok(runningView.updatedAt>=submitted.createdAt)
      const execution={owner,jobId:running.id,referenceId,sha256:sha,executionId:running.executionId}
      assert.ok(await worker.referenceForExecution(execution))
      for(let i=0;i<2;i++){
        const revoked=await call('DELETE',revokePath)
        assert.equal(revoked.statusCode,200,revoked.body)
        assert.deepEqual(JSON.parse(revoked.body),{revoked:true})
      }
      const attempts=[
        await call('POST','/references',generate,refBody),
        await call('POST','/jobs',generate,JSON.stringify({...request,idempotencyKey:randomUUID(),referenceId})),
      ]
      for(const attempt of attempts){
        assert.equal(attempt.statusCode,403,attempt.body)
        assert.deepEqual(JSON.parse(attempt.body),{error:'consent_revoked'})
      }
      assert.equal(await worker.referenceForExecution(execution),null)
      const terminal=await worker.getOwned({owner,id:running.id})
      assert.equal(terminal.status,'failed')
      assert.equal(terminal.error,'consent_revoked')
      assert.equal(terminal.chargedCredits,0)
      assert.ok(terminal.updatedAt>=runningView.updatedAt)
      assert.deepEqual(await worker.balance({owner}),{available:1,reserved:0})
      const {rows}=await admin.query(`SELECT c.account_id,c.status,c.consent_version,c.reference_sha256,
        ARRAY(SELECT action FROM cloud_ai.consent_audit a WHERE a.consent_id=c.consent_id ORDER BY recorded_at) AS actions
        FROM cloud_ai.consents c WHERE c.consent_id=$1`,[consent.consentId])
      assert.deepEqual(rows,[{account_id:owner,status:'revoked',consent_version:'v1.2',reference_sha256:sha,actions:['verified','revoked']}])
      const unbound=JSON.parse((await call('POST','/consents',auth,attest)).body)
      assert.equal((await call('DELETE',`/consents/${unbound.consentId}`)).statusCode,200)
      const after=await call('POST','/references',generate,JSON.stringify({...JSON.parse(refBody),consentId:unbound.consentId}))
      assert.equal(after.statusCode,403)
      assert.deepEqual(JSON.parse(after.body),{error:'consent_revoked'})
    })
    await t.test('production job limits serialize competing admissions and preserve replay', async () => {
      const limited = createPostgresRepository({ config, limits: { maxJobsPerMinute: 2, maxActivePerAccount: 1 } })
      repos.push(limited)
      const owner = 'hardening-job-limits'
      for (let i = 0; i < 3; i++) await grant(`hardening-job-${i}`, owner)
      const inputs = []
      for (let i = 0; i < 3; i++) inputs.push(await admission(owner, `limited-job-${i}`))
      const results = await Promise.allSettled(inputs.slice(0, 2).map(input => limited.admit(input)))
      const winner = results.findIndex(result => result.status === 'fulfilled')
      assert.notEqual(winner, -1)
      const rejected = results[1 - winner].reason
      assert.equal(rejected.code, 'rate_limited')
      assert.equal(rejected.retryAfter, 60)
      const id = results[winner].value.id
      assert.equal((await limited.admit(inputs[winner])).id, id)
      await limited.settle({ id, status: 'cancelled', at })
      const second = await limited.admit({ ...inputs[1 - winner], at: at + 1000 })
      await limited.settle({ id: second.id, status: 'cancelled', at: at + 1000 })
      await assert.rejects(limited.admit({ ...inputs[2], at: at + 20_000 }),
        { code: 'rate_limited', retryAfter: 40 })
      assert.equal((await limited.admit({ ...inputs[2], at: at + 60_000 - 1 }).catch(error => error)).retryAfter, 1)
    })

    const { createCloudAiRuntimeFromEnv, runCloudAiMaintenance } = require('../../netlify/lib/cloud-ai/runtime.cjs')
    const { createBrokerOutputMedia } = require('../../netlify/lib/cloud-ai/private-audio.cjs')
    const { digest } = require('../../netlify/lib/cloud-ai/reference-storage.cjs')
    const { wav } = require('./fixtures.cjs')
    const key = Buffer.alloc(32, 91)
    const hardenedEnv = { ...env, CLOUD_AI_MEDIA_KEY: key.toString('base64'), CLOUD_AI_REFERENCE_GRANTS_PER_MINUTE: '1' }
    const telemetry = () => {}
    const runtime = createCloudAiRuntimeFromEnv(hardenedEnv, { telemetry })
    const broker = createPostgresRepository({ config, mediaKey: key, privateReferences: true })
    repos.push(runtime, broker)
    const audio = wav()
    const issue = async (owner, consent) => runtime.handleCloudAi({ httpMethod: 'POST', path: '/cloud-ai/references',
      body: JSON.stringify({ consentId: consent.consentId, sha256: digest(audio), requestDigest: sha256 }) },
    { accountId: owner, scopes: ['cloud-ai:generate'] })
    let deletionOwner, deletionReference
    await t.test('reference grant races share one durable window and HTTP returns its deadline', async () => {
      deletionOwner = await runtime.resolveAccount('auth0|hardening-deletion')
      const consents = await Promise.all([0, 1].map(() => broker.recordConsent({ owner: deletionOwner, version: 'v1.2' })))
      const responses = await Promise.all(consents.map(consent => issue(deletionOwner, consent)))
      assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 429])
      const rejected = responses.find(response => response.statusCode === 429)
      assert.deepEqual(JSON.parse(rejected.body), { error: 'rate_limited' })
      assert.ok(+rejected.headers['Retry-After'] > 0 && +rejected.headers['Retry-After'] <= 60)
      const index = responses.findIndex(response => response.statusCode === 200)
      deletionReference = JSON.parse(responses[index].body).referenceId
      assert.equal((await issue(deletionOwner, consents[index])).body, responses[index].body)
      assert.equal((await runtime.handleCloudAi({ httpMethod: 'POST', path: `/cloud-ai/references/${deletionReference}`,
        isBase64Encoded: true, body: audio.toString('base64') },
      { accountId: deletionOwner, scopes: ['cloud-ai:generate'] })).statusCode, 200)
    })

    let deletion
    await t.test('delete resumes across bounded runs and commits one event with preserved ledger linkage', async () => {
      assert.ok(deletionReference)
      await grant('hardening-delete', deletionOwner)
      const input = await admission(deletionOwner, 'deletion-active-job')
      const active = await repo.admit(input)
      const app = await open('cloud_ai_app')
      await assert.rejects(app.query('DELETE FROM cloud_ai.reference_uploads WHERE reference_id=$1', [deletionReference]),
        { code: '23514' })
      await assert.rejects(app.query("DELETE FROM cloud_ai.outbox WHERE job_id=$1", [active.id]), { code: '23514' })
      deletion = await repo.requestAccountDeletion({ owner: deletionOwner, at: Date.now() })
      const run = options => runCloudAiMaintenance({ ...hardenedEnv, CLOUD_AI_MAINTENANCE_BATCH_SIZE: '1' },
        { now: Date.now, telemetry, ...options })
      assert.equal((await run({ signal: AbortSignal.abort() })).aborted, true)
      await admin.query('BEGIN')
      try {
        await admin.query('SELECT account_id FROM cloud_ai.accounts WHERE account_id=$1 FOR NO KEY UPDATE', [deletionOwner])
        await run()
        assert.equal((await admin.query('SELECT completed_at FROM cloud_ai.account_deletion_requests WHERE request_id=$1',
          [deletion.requestId])).rows[0].completed_at, null)
      } finally { await admin.query('ROLLBACK') }
      let state
      for (let i = 0; i < 18; i++) {
        await Promise.all([run(), run()])
        state = await repo.requestAccountDeletion({ owner: deletionOwner, at: Date.now() })
        if (state.state === 'completed') break
      }
      assert.deepEqual(state, { ...deletion, state: 'completed' })
      await run()
      const { rows: [saved] } = await admin.query(`SELECT j.fingerprint,j.reference_id,j.consent_id,j.idempotency_key,
        (SELECT count(*)::int FROM cloud_ai.ledger_entries WHERE job_id=j.job_id) AS ledger,
        (SELECT count(*)::int FROM cloud_ai.purchase_events WHERE account_id=j.account_id) AS purchases,
        (SELECT count(*)::int FROM cloud_ai.consents WHERE account_id=j.account_id) AS consents,
        (SELECT count(*)::int FROM cloud_ai.private_media_objects WHERE account_id=j.account_id AND ciphertext IS NOT NULL) AS media,
        (SELECT count(*)::int FROM cloud_ai.account_events WHERE kind='data.deleted' AND subject_id=$2) AS events
        FROM cloud_ai.jobs j WHERE job_id=$1`, [active.id, deletion.requestId])
      assert.deepEqual(saved, { fingerprint: null, reference_id: null, consent_id: null, idempotency_key: null,
        ledger: 2, purchases: 1, consents: 3, media: 0, events: 1 })
      await assert.rejects(repo.getOwned({ owner: deletionOwner, id: active.id }), { code: 'job_not_found' })
    })

    await t.test('concurrent maintenance erases expired output and reference, then scrubs metadata at retention', async () => {
      const owner = await runtime.resolveAccount('auth0|hardening-retention')
      const consent = await broker.recordConsent({ owner, version: 'v1.2' })
      const response = await issue(owner, consent)
      assert.equal(response.statusCode, 200)
      const { referenceId } = JSON.parse(response.body)
      await grant('hardening-retention', owner)
      const input = await admission(owner, 'hardening-retention-job')
      const jobAt = Date.now()
      const admitted = await repo.admit({ ...input, at: jobAt })
      const workerId = randomUUID()
      const running = await repo.claim({ id: admitted.id, workerId, policy, at: jobAt })
      await repo.markDispatch({ id: admitted.id, executionId: running.executionId, workerId, at: jobAt })
      await repo.complete({ id: admitted.id, at: jobAt, ack: {
        executionId: running.executionId, terminal: true, durable: true, fenced: true,
      } })
      const write = await repo.beginWrite({ id: admitted.id, policy, at: jobAt })
      const outputExpiresAt = jobAt + 30_000
      const media = createBrokerOutputMedia(broker.privateAudio)
      await media.putOutput(admitted.id, audio, outputExpiresAt, { owner, writeId: write.id, objectKey: write.objectKey })
      await repo.closeWrite({ id: admitted.id, writeId: write.id, at: jobAt })
      await repo.settle({ id: admitted.id, status: 'succeeded', writeId: write.id, outputExpiresAt, at: jobAt })
      await admin.query('INSERT INTO cloud_ai.job_secrets VALUES($1,$2,$3)', [admitted.id, 'legacy prompt', 'legacy reference text'])
      const run = now => runCloudAiMaintenance(hardenedEnv, { now, telemetry })
      const early = await Promise.all([run(jobAt + 1), run(jobAt + 1)])
      assert.equal(early.reduce((n, result) => n + result.textsErased, 0), 1)
      assert.deepEqual(await media.readOutput(admitted.id, { owner, writeId: write.id, objectKey: write.objectKey }), audio)
      const now = Date.now() + 6 * 60_000
      const batches = await Promise.all([run(now), run(now)])
      assert.equal(batches.reduce((n, result) => n + result.textsErased, 0), 0)
      assert.equal((await admin.query('SELECT state FROM cloud_ai.reference_uploads WHERE reference_id=$1',
        [referenceId])).rows[0].state, 'deleted')
      assert.deepEqual((await admin.query('SELECT ciphertext,sha256,expires_at FROM cloud_ai.private_media_objects WHERE write_id=$1',
        [write.id])).rows[0], { ciphertext: null, sha256: null, expires_at: null })
      assert.equal((await repo.getOwned({ id: admitted.id, owner })).status, 'succeeded')
      await broker.sweep({ at: now, workerId: randomUUID() })
      assert.equal((await admin.query('SELECT output_pending FROM cloud_ai.jobs WHERE job_id=$1',
        [admitted.id])).rows[0].output_pending, false)
      assert.equal((await run(now)).textsErased, 0)
      const old = jobAt + 90 * 86_400_000
      await Promise.all([run(old), run(old)])
      await assert.rejects(repo.getOwned({ id: admitted.id, owner }), { code: 'job_not_found' })
      const read = await runtime.handleCloudAi({ httpMethod: 'GET', path: `/cloud-ai/jobs/${admitted.id}/audio` },
        { accountId: owner, scopes: ['cloud-ai:generate'] })
      assert.equal(read.statusCode, 404)
      assert.deepEqual(JSON.parse(read.body), { error: 'job_not_found' })
      assert.equal((await run(old)).jobsScrubbed, 0)
    })

    await t.test('pull outbox pages per consumer and redelivers across concurrent readers until ack', async () => {
      const consumer = 'entitlements'
      const read = options => runtime.readOutbox({ consumer, ...options })
      const ack = eventId => runtime.ackOutbox({ consumer, eventId })
      const previous = []
      for (;;) {
        const { events } = await read({ limit: 100 })
        if (!events.length) break
        for (const event of events) await ack(event.eventId)
        previous.push(...events)
      }
      assert.ok(previous.some(event => event.type === 'credits.reversed'))
      assert.ok(previous.every(event => event.type.startsWith('credits.')))
      const owner = 'hardening-outbox'
      owners.set('stripe:pull-outbox', owner)
      const { grantId } = await grant('pull-outbox', owner)
      const { reversalId } = await reverse('pull-outbox')
      const [first, concurrent] = await Promise.all([read({ limit: 1 }), read({ limit: 1 })])
      assert.deepEqual(first, concurrent)
      const [event] = first.events
      assert.equal(first.nextCursor, event.eventId)
      assert.deepEqual(event, { eventId: event.eventId, type: 'credits.granted', occurredAt: at,
        payload: { accountId: owner, purchaseEventId: 'stripe:pull-outbox', grantId, credits: 1 } })
      const tail = await read({ cursor: first.nextCursor, limit: 1 })
      assert.deepEqual(tail, { nextCursor: null, events: [{
        eventId: tail.events[0].eventId, type: 'credits.reversed', occurredAt: at,
        payload: { accountId: owner, purchaseEventId: 'stripe:pull-outbox', reversalId, reason: 'refund', credits: 1 },
      }] })
      assert.deepEqual(await read({ limit: 1 }), first)
      await Promise.all([ack(event.eventId), ack(event.eventId)])
      const stamp = async () => (await admin.query('SELECT acknowledged_at FROM cloud_ai.event_subscriptions WHERE event_id=$1',
        [event.eventId])).rows[0].acknowledged_at
      const acknowledgedAt = await stamp()
      assert.ok(acknowledgedAt instanceof Date)
      await ack(event.eventId)
      assert.deepEqual(await stamp(), acknowledgedAt)
      assert.deepEqual(await read(), tail)
      assert.deepEqual(await read({ cursor: first.nextCursor }), tail)

      const { rows: [{ event_id: foreign }] } = await admin.query(
        "SELECT event_id FROM cloud_ai.account_events WHERE kind='data.deleted' AND subject_id=$1", [deletion.requestId])
      for (const unknown of [randomUUID(), foreign]) {
        await assert.rejects(ack(unknown), { code: 'outbox_event_not_found' })
        await assert.rejects(read({ cursor: unknown }), { code: 'invalid_outbox_cursor' })
      }
      await assert.rejects(read({ consumer: '05' }), { code: 'unregistered_outbox_consumer' })
      await assert.rejects(runtime.ackOutbox({ consumer: '04', eventId: tail.events[0].eventId }),
        { code: 'unregistered_outbox_consumer' })
      await ack(tail.events[0].eventId)
      assert.deepEqual(await read(), { events: [], nextCursor: null })
    })

    await t.test('outbox receipts commit atomically, roll back failures, and serialize concurrent callbacks', async () => {
      const consumer = 'entitlements'
      const owner = 'receipt-test'
      const { grantId } = await grant('outbox-receipt', owner)
      const { events } = await runtime.readOutbox({ consumer })
      const { eventId } = events.find(event => event.payload.grantId === grantId)
      const options = { consumer, eventId }
      const state = async () => (await admin.query(`SELECT a.spending_frozen,s.acknowledged_at IS NOT NULL AS acked,
        EXISTS(SELECT FROM cloud_ai.outbox_receipts r WHERE r.consumer=s.consumer AND r.event_id=s.event_id) AS receipt
        FROM cloud_ai.accounts a CROSS JOIN cloud_ai.event_subscriptions s WHERE a.account_id=$1
          AND s.consumer=$2 AND s.event_id=$3`, [owner, consumer, eventId])).rows[0]
      const update = tx => tx.query('UPDATE cloud_ai.accounts SET spending_frozen=true WHERE account_id=$1', [owner])
      const untouched = { spending_frozen: false, acked: false, receipt: false }
      await assert.rejects(runtime.withOutboxReceipt(options, async tx => {
        await update(tx)
        throw new Error('consumer failed')
      }), { code: 'outbox_processing_failed' })
      assert.deepEqual(await state(), untouched)
      assert.ok((await runtime.readOutbox({ consumer })).events.some(event => event.eventId === eventId))
      await assert.rejects(runtime.withOutboxReceipt(options, tx => tx.query('SELECT 1; COMMIT')),
        { code: 'outbox_processing_failed' })

      let entered, proceed, savedTransaction, calls = 0
      const ready = new Promise(resolve => { entered = resolve })
      const hold = new Promise(resolve => { proceed = resolve })
      const callback = async tx => {
        calls++
        savedTransaction = tx
        await update(tx)
        entered()
        await hold
        return 'processed'
      }
      const first = runtime.withOutboxReceipt(options, callback)
      let second, failure
      try {
        await Promise.race([ready, first.then(() => assert.fail('callback exited early'))])
        second = runtime.withOutboxReceipt(options, callback)
        failure = runtime.recordConsumerFailure({ ...options, errorCode: 'outbox_processing_failed' })
        assert.deepEqual(await state(), untouched)
      } finally { proceed() }
      assert.deepEqual(await Promise.all([first, second]), [{ skipped: false, result: 'processed' }, { skipped: true }])
      assert.deepEqual(await failure, { attempts: 0, nextAttemptAt: null, stuck: false, becameStuck: false })
      assert.equal(await runtime.consumerEventState(options), null)
      assert.equal(calls, 1)
      assert.deepEqual(await state(), { spending_frozen: true, acked: true, receipt: true })
      assert.equal((await runtime.readOutbox({ consumer })).events.some(event => event.eventId === eventId), false)
      await assert.rejects(savedTransaction.query('SELECT 1'), { code: 'outbox_transaction_closed' })

      await admin.query('UPDATE cloud_ai.event_subscriptions SET acknowledged_at=NULL WHERE event_id=$1', [eventId])
      const never = () => assert.fail('callback ran for replay or foreign event')
      assert.deepEqual(await runtime.withOutboxReceipt(options, never), { skipped: true })
      assert.equal((await state()).acked, true)
      const { rows: [{ event_id: foreign }] } = await admin.query(
        "SELECT event_id FROM cloud_ai.account_events WHERE kind='data.deleted' LIMIT 1")
      for (const invalid of [foreign, randomUUID()])
        await assert.rejects(runtime.withOutboxReceipt({ consumer, eventId: invalid }, never), { code: 'outbox_event_not_found' })
      await assert.rejects(runtime.withOutboxReceipt({ consumer: '05', eventId }, never), { code: 'unregistered_outbox_consumer' })

      const app = await open('cloud_ai_app')
      await assert.rejects(app.query('UPDATE cloud_ai.outbox_receipts SET recorded_at=recorded_at'), { code: '42501' })
      await assert.rejects(app.query('DELETE FROM cloud_ai.outbox_receipts'), { code: '42501' })
    })

    await t.test('consumer retry windows, rollback, stuck alerts, reset, and grants', async () => {
      const consumer = 'entitlements'
      const owner = 'retry-test'
      const { grantId } = await grant('outbox-retry', owner)
      const sibling = await grant('outbox-retry-sibling', owner)
      const retryRuntime = createCloudAiRuntimeFromEnv({ ...hardenedEnv,
        CLOUD_AI_OUTBOX_RETRY_BASE_MS: '10000', CLOUD_AI_OUTBOX_RETRY_MAX_MS: '25000',
        CLOUD_AI_OUTBOX_STUCK_AFTER_ATTEMPTS: '4',
      })
      try {
        const read = () => retryRuntime.readOutbox({ consumer })
        const { eventId } = (await read()).events.find(event => event.payload.grantId === grantId)
        const args = { consumer, eventId }
        const lookup = () => retryRuntime.consumerEventState(args)
        const errorCode = 'outbox_processing_failed'
        const record = now => retryRuntime.recordConsumerFailure({ ...args, errorCode, now })
        const start = Date.now() + 60_000
        assert.equal(await lookup(), null)
        await assert.rejects(retryRuntime.withOutboxReceipt(args, async tx => {
          await tx.query('UPDATE cloud_ai.accounts SET spending_frozen=true WHERE account_id=$1', [owner])
          throw Error('rollback')
        }), { code: errorCode })
        assert.equal((await admin.query('SELECT spending_frozen FROM cloud_ai.accounts WHERE account_id=$1',
          [owner])).rows[0].spending_frozen, false)
        await assert.rejects(retryRuntime.recordConsumerFailure({ ...args, errorCode: 'arbitrary text', now: start }),
          { code: 'invalid_outbox_error_code' })
        let now = start
        for (const [index, delay] of [10_000, 20_000, 25_000, null].entries()) {
          const reports = await Promise.all([record(now), record(now + 1), record(now + 2)])
          const state = await lookup()
          assert.ok(state.lastFailedAt >= now && state.lastFailedAt <= now + 2)
          const nextAttemptAt = delay === null ? null : state.lastFailedAt + delay
          const expected = { attempts: index + 1, nextAttemptAt, stuck: delay === null }
          assert.deepEqual(reports.map(report => report.becameStuck).sort(), [false, false, expected.stuck])
          for (const { becameStuck, ...report } of reports) assert.deepEqual(report, expected)
          assert.equal(state.firstFailedAt >= start && state.firstFailedAt <= start + 2, true)
          assert.equal(state.lastErrorCode, errorCode)
          assert.equal(state.attempts, expected.attempts)
          assert.equal(state.stuck, expected.stuck)
          const { events } = await read()
          assert.ok(events.some(event => event.payload.grantId === sibling.grantId))
          assert.ok(!events.some(event => event.eventId === eventId))
          await assert.rejects(retryRuntime.withOutboxReceipt(args, () => assert.fail('deferred callback ran')),
            { code: 'outbox_retry_deferred' })
          now = (state.nextAttemptAt ?? now) + 3
        }
        assert.deepEqual(await record(now), { attempts: 4, nextAttemptAt: null, stuck: true, becameStuck: false })
        await assert.rejects(retryRuntime.consumerEventState({ ...args, consumer: '05' }),
          { code: 'unregistered_outbox_consumer' })
        const app = await open('cloud_ai_app')
        const table = 'cloud_ai.outbox_consumer_failures'
        await assert.rejects(app.query(`UPDATE ${table} SET consumer=consumer`), { code: '42501' })
        await assert.rejects(app.query(`INSERT INTO ${table}(consumer,event_id,attempts,alerted_at)
          VALUES($1,$2,0,now())`, [consumer, eventId]), { code: '42501' })
        await assert.rejects(app.query(`DELETE FROM ${table}`), { code: '42501' })
        await assert.rejects(app.query(`INSERT INTO ${table}(consumer,event_id,attempts)
          VALUES('05',$1,0)`, [eventId]), { code: '23503' })
        await assert.rejects(app.query(`UPDATE ${table} SET last_error_code='arbitrary text'
          WHERE consumer=$1 AND event_id=$2`, [consumer, eventId]), { code: '23514' })

        // Add a second subscription in a rolled-back fixture. Production registers only entitlements.
        const { deliveryOperations } = require('../../netlify/lib/cloud-ai/pg/events.cjs')
        const siblingId = (await read()).events.find(event => event.payload.grantId === sibling.grantId).eventId
        await admin.query('BEGIN')
        try {
          await admin.query(`ALTER TABLE cloud_ai.event_subscriptions DROP CONSTRAINT event_subscriptions_consumer_check`)
          await admin.query(`INSERT INTO cloud_ai.event_subscriptions(consumer,event_id) VALUES('fixture',$1)`, [siblingId])
          await admin.query(`INSERT INTO ${table}
            (consumer,event_id,attempts,last_error_code,first_failed_at,last_failed_at,stuck_at)
            VALUES('fixture',$1,1,$2,now(),now(),now())`, [siblingId, errorCode])
          const delivery = deliveryOperations(fn => fn(admin), async (c, sql, values) =>
            (await c.query(sql, values)).rows[0])
          assert.ok((await delivery.readOutbox({ consumer })).events.some(event => event.eventId === siblingId))
          assert.equal(await delivery.consumerEventState({ consumer, eventId: siblingId }), null)
        } finally { await admin.query('ROLLBACK') }

        const alerts = []
        const run = () => runCloudAiMaintenance(hardenedEnv, { now, telemetry: event => {
          if (event.code === 'outbox_consumer_stuck') alerts.push(event)
        } })
        const summaries = await Promise.all([run(), run()])
        assert.equal(summaries.reduce((count, summary) => count + summary.outboxAlertsRaised, 0), 1)
        for (const summary of summaries) assert.deepEqual(summary.outboxStuckByConsumer, { entitlements: 1 })
        assert.deepEqual(alerts, [{ code: 'outbox_consumer_stuck', consumer, eventId }])
        for (let cycle = 0; cycle < 2; cycle++) {
          assert.deepEqual(await retryRuntime.resetStuckEvent({ ...args, operator: 'ops:retry-test' }), { reset: true })
          const reset = await lookup()
          assert.deepEqual(await retryRuntime.resetStuckEvent({ ...args, operator: 'ops:other' }), { reset: false })
          assert.deepEqual(await lookup(), reset)
          assert.deepEqual(reset, { attempts: 0, nextAttemptAt: null, stuck: false, lastErrorCode: null,
            firstFailedAt: null, lastFailedAt: null, stuckAt: null, alertedAt: now,
            resetBy: 'ops:retry-test', resetAt: reset.resetAt })
          assert.ok(Number.isSafeInteger(reset.resetAt))
          assert.ok((await read()).events.some(event => event.eventId === eventId))
          if (cycle === 0) {
            // Drive the next cycle with a past clock to test eligibility after backoff expires.
            let at = Date.now() - 120_000
            for (let attempt = 1; attempt <= 4; attempt++) {
              const state = await record(at)
              assert.equal(state.attempts, attempt)
              assert.equal(state.becameStuck, attempt === 4)
              if (state.nextAttemptAt !== null) {
                assert.ok((await read()).events.some(event => event.eventId === eventId))
                at = state.nextAttemptAt
              }
            }
            assert.deepEqual(await record(at + 1), { attempts: 4, nextAttemptAt: null, stuck: true, becameStuck: false })
            assert.equal((await run()).outboxAlertsRaised, 0)
          }
        }
        assert.deepEqual((await run()).outboxStuckByConsumer, { entitlements: 0 })
        await retryRuntime.ackOutbox(args)
        assert.deepEqual(await record(now), { attempts: 0, nextAttemptAt: null, stuck: false, becameStuck: false })
        assert.equal((await lookup()).attempts, 0)
        assert.equal(alerts.length, 1)
      } finally { await retryRuntime.close() }
    })

    await t.test('outbox retry holds later events for the same purchase and consumer', async () => {
      const consumer = 'entitlements'
      const owner = 'outbox-ordering-hold'
      const errorCode = 'outbox_processing_failed'
      const retryRuntime = createCloudAiRuntimeFromEnv({ ...hardenedEnv,
        CLOUD_AI_OUTBOX_RETRY_BASE_MS: '10000', CLOUD_AI_OUTBOX_STUCK_AFTER_ATTEMPTS: '2',
      })
      repos.push(retryRuntime)
      const read = async cursor => (await retryRuntime.readOutbox({ consumer, cursor })).events.map(e => e.eventId)
      const rejectReceipt = eventId => assert.rejects(retryRuntime.withOutboxReceipt({ consumer, eventId },
        () => assert.fail('held callback ran')), { code: 'outbox_retry_deferred' })

      for (const mode of ['ack', 'reset', 'receipt']) {
        const original = `hold-${mode}`
        const win = `${original}-dispute:won`
        owners.set(`stripe:${original}`, owner)
        disputes.set(`stripe:${win}`, `stripe:${original}`)
        const { grantId } = await grant(original, owner)
        const { reversalId } = await reverse(original, 'chargeback')
        const reinstatement = await grant(win, owner)
        const sibling = await grant(`${original}-sibling`, owner)
        const { events } = await retryRuntime.readOutbox({ consumer })
        const eventId = events.find(e => e.payload.grantId === grantId).eventId
        const reversal = events.find(e => e.payload.reversalId === reversalId)
        const restored = events.find(e => e.payload.grantId === reinstatement.grantId)
        const siblingId = events.find(e => e.payload.grantId === sibling.grantId).eventId
        assert.equal(reversal.payload.purchaseEventId, `stripe:${original}`)
        assert.equal(restored.payload.purchaseEventId, `stripe:${win}`)
        const family = [eventId, reversal.eventId, restored.eventId]
        const args = { consumer, eventId }
        const ack = id => retryRuntime.ackOutbox({ consumer, eventId: id })
        const record = now => retryRuntime.recordConsumerFailure({ ...args, errorCode, now })
        const visible = async cursor => (await read(cursor)).filter(id => [...family, siblingId].includes(id))
        const future = Date.now() + 60_000
        const deferred = await record(mode === 'receipt' ? Date.now() - 60_000 : future)
        assert.equal(deferred.stuck, false)
        assert.deepEqual(await visible(), mode === 'receipt' ? [eventId, siblingId] : [siblingId])
        assert.deepEqual(await visible(eventId), [siblingId])
        await rejectReceipt(reversal.eventId)
        await rejectReceipt(restored.eventId)

        if (mode === 'ack') {
          await ack(eventId)
        } else if (mode === 'reset') {
          assert.equal((await record(deferred.nextAttemptAt)).stuck, true)
          assert.deepEqual(await visible(), [siblingId])
          await rejectReceipt(reversal.eventId)
          assert.deepEqual(await retryRuntime.resetStuckEvent({ ...args, operator: 'ops:ordering-test' }), { reset: true })
          assert.deepEqual(await visible(), [...family, siblingId])

          // Register a fixture subscription with an earlier position and a stuck state for the same grant.
          const { deliveryOperations } = require('../../netlify/lib/cloud-ai/pg/events.cjs')
          const transaction = fn => fn(admin)
          const delivery = deliveryOperations(transaction, async (c, sql, values) =>
            (await c.query(sql, values)).rows[0], transaction)
          await admin.query('BEGIN')
          try {
            await admin.query('ALTER TABLE cloud_ai.event_subscriptions DROP CONSTRAINT event_subscriptions_consumer_check')
            await admin.query(`INSERT INTO cloud_ai.event_subscriptions(consumer,event_id,stream_position)
              OVERRIDING SYSTEM VALUE VALUES('fixture',$1,0)`, [eventId])
            await admin.query(`INSERT INTO cloud_ai.outbox_consumer_failures
              (consumer,event_id,attempts,last_error_code,first_failed_at,last_failed_at,stuck_at)
              VALUES('fixture',$1,1,$2,now(),now(),now())`, [eventId, errorCode])
            assert.ok((await delivery.readOutbox({ consumer })).events.some(e => e.eventId === reversal.eventId))
            assert.equal((await delivery.withOutboxReceipt({ consumer, eventId: reversal.eventId }, () => {})).skipped, false)
          } finally { await admin.query('ROLLBACK') }
          await ack(eventId)
        } else {
          assert.equal((await retryRuntime.withOutboxReceipt(args, () => {})).skipped, false)
        }

        assert.deepEqual(await visible(), [reversal.eventId, restored.eventId, siblingId])
        for (const id of [reversal.eventId, restored.eventId, siblingId]) await ack(id)
      }
    })

    await t.test('production grantCredits rejects dev before resolving a SKU', async () => {
      const { createCloudAiRuntimeFromEnv } = require('../../netlify/lib/cloud-ai/runtime.cjs')
      const production = createCloudAiRuntimeFromEnv(hardenedEnv, {
        creditIntake: { resolveSku: () => assert.fail('dev reached the catalog resolver'), resolveReversal: () => null },
      })
      repos.push(production)
      await assert.rejects(production.grantCredits({ source: 'dev', purchaseEventId: 'dev:seed_' + 'a'.repeat(48),
        sku: 'dev-seed', accountId: 'receipt-test', credits: 1, occurredAt: at }), { code: 'invalid_purchase' })
    })

    await t.test('24-hour overdue deletion alerts once across overlapping maintenance runs', async () => {
      const owner = 'hardening-overdue'
      await grant('hardening-overdue', owner)
      const admitted = await repo.admit(await admission(owner, 'hardening-overdue-job'))
      const workerId = randomUUID()
      const running = await repo.claim({ id: admitted.id, workerId, policy, at })
      await repo.markDispatch({ id: admitted.id, executionId: running.executionId, workerId, at })
      const requestedAt = at + 1000
      const { requestId } = await repo.requestAccountDeletion({ owner, at: requestedAt })
      const due = requestedAt + 24 * 60 * 60 * 1000
      const alerts = []
      const run = now => runCloudAiMaintenance(hardenedEnv, { now, telemetry: event => {
        if (event.code === 'deletion_overdue') alerts.push(event)
      } })
      assert.equal((await run(due - 1)).deletionsOverdue, 0)
      assert.deepEqual(alerts, [])
      await admin.query('BEGIN')
      try {
        await admin.query('LOCK TABLE cloud_ai.outbox_consumer_failures IN ACCESS EXCLUSIVE MODE')
        await assert.rejects(runCloudAiMaintenance({ ...hardenedEnv, CLOUD_AI_DB_LOCK_MS: '100' },
          { now: due, telemetry: event => { if (event.code === 'deletion_overdue') alerts.push(event) } }),
        { code: 'database_unavailable' })
        const { rows: [request] } = await admin.query(
          'SELECT overdue_alerted_at FROM cloud_ai.account_deletion_requests WHERE request_id=$1', [requestId])
        assert.equal(request.overdue_alerted_at, null)
        assert.deepEqual(alerts, [])
      } finally { await admin.query('ROLLBACK') }
      const results = await Promise.all([run(due), run(due)])
      assert.deepEqual(results.map(result => result.deletionsOverdue), [1, 1])
      assert.equal(results.reduce((total, result) => total + result.deletionAlertsRaised, 0), 1)
      assert.deepEqual(alerts, [{ code: 'deletion_overdue', count: 1 }])
      assert.equal((await run(due + 1)).deletionAlertsRaised, 0)
      await repo.complete({ id: admitted.id, at: due + 2, ack: {
        executionId: running.executionId, terminal: true, durable: true, fenced: true,
      } })
      assert.equal((await run(due + 3)).deletionsOverdue, 0)
      assert.equal((await repo.requestAccountDeletion({ owner, at: due + 4 })).requestId, requestId)
      assert.deepEqual(alerts, [{ code: 'deletion_overdue', count: 1 }])
    })
    await t.test('undispatched claims release capacity on cancel or restart and old terminal claims are repaired', async () => {
      const startedAt = Date.now()
      const claim = async owner => {
        await grant(owner, owner)
        const input = await admission(owner, owner, startedAt)
        input.ref.expiresAt = startedAt + 5_000
        const job = await repo.admit(input)
        const workerId = randomUUID()
        const running = await repo.claim({ id: job.id, workerId, policy, at: startedAt })
        assert.ok(running?.executionId)
        return { id: job.id, executionId: running.executionId, workerId }
      }
      const cancelled = await claim('undispatched-cancel')
      const options = { id: cancelled.id, owner: 'undispatched-cancel', status: 'cancelled', at: startedAt + 1 }
      const results = await Promise.all([repo.settle(options), repo.settle(options)])
      assert.ok(results.every(job => job.status === 'cancelled' && job.chargedCredits === 0))
      assert.equal((await repo.get({ id: cancelled.id })).providerState, 'released')
      assert.equal(await repo.markDispatch({ ...cancelled, at: startedAt + 1 }), false)
      assert.deepEqual(await repo.balance({ owner: 'undispatched-cancel' }), { available: 1, reserved: 0 })

      // Recreate a terminal occupied row left by the previous settlement code.
      await admin.query('UPDATE cloud_ai.jobs SET provider_state=\'occupied\' WHERE job_id=$1', [cancelled.id])
      await admin.query(`UPDATE cloud_ai.job_executions SET state='occupied',completed_at=NULL,
        completion_evidence=NULL,last_discover_disposition=NULL WHERE job_id=$1`, [cancelled.id])
      const deletion = await repo.requestAccountDeletion({ owner: 'undispatched-cancel', at: startedAt + 2 })
      const expired = await claim('undispatched-expiry')
      const run = () => runCloudAiMaintenance(hardenedEnv, { now: startedAt + 6_000, telemetry })
      const passes = [...await Promise.all([run(), run()]), await run()]
      assert.equal(passes.reduce((total, pass) => total + pass.undispatchedExecutionsReleased, 0), 1)
      assert.equal((await repo.get({ id: expired.id })).providerState, 'released')
      assert.equal((await repo.getOwned({ id: expired.id, owner: 'undispatched-expiry' })).status, 'failed')
      assert.deepEqual(await repo.balance({ owner: 'undispatched-expiry' }), { available: 1, reserved: 0 })
      assert.deepEqual(await repo.requestAccountDeletion({ owner: 'undispatched-cancel', at: startedAt + 6_000 }),
        { ...deletion, state: 'completed' })
      const { rows } = await admin.query(`SELECT job_id,array_agg(kind ORDER BY kind) AS entries
        FROM cloud_ai.ledger_entries WHERE job_id=ANY($1::uuid[]) GROUP BY job_id`, [[cancelled.id, expired.id]])
      assert.equal(rows.length, 2)
      assert.ok(rows.every(row => row.entries.join() === 'release,reserve'))
    })
    const { purchaseReversalCases } = require('./purchase-reversal-cases.cjs')
    await purchaseReversalCases(t, { admin, migrator, config, repos, env: hardenedEnv, admission, at })
  } catch (error) {
    primary = error
    throw error
  } finally {
    const errors = (await Promise.allSettled([
      ...repos.map(repo => Promise.resolve().then(() => repo.close())),
      ...clients.map(client => Promise.resolve().then(() => client.end())),
    ])).filter(result => result.status === 'rejected').map(result => result.reason)
    let stopped = !started
    if (started) try {
      run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'])
      await foregroundExited
      stopped = true
    } catch (error) {
      errors.push(error)
      if (foreground) { foreground.kill(); await foregroundExited; stopped = true }
    }
    if (stopped) try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 })
    } catch (error) { errors.push(error) }
    if (errors.length) {
      for (const error of errors) t.diagnostic(`PostgreSQL test cleanup: ${error.stack ?? error}`)
      if (!primary && !t.signal.aborted) throw new AggregateError(errors, 'PostgreSQL test cleanup failed')
    }
  }
})
