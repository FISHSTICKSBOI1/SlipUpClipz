'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, realpathSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { createServer } = require('node:net')
const { once } = require('node:events')
const { createPilotLogAttestationController, createPilotLogAttestationReader } =
  require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-attestations.cjs')
const { createPilotPermitAuthorizer, createPilotPermitConsumer } =
  require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-permits.cjs')
const { createWorkerGenerations } = require('../../netlify/lib/cloud-ai/pg/worker-generations.cjs')

const bin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const hash = value => createHash('sha256').update(value).digest('hex')

test('disposable PostgreSQL gates synthetic permits, consumes once, and fences issued generations',
  { skip: bin === undefined, timeout: 90_000 }, async () => {
    const { Client, Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
    const { pilotMigrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-log-attestation-test-'))
    const data = join(root, 'data')
    const connection = { host: '127.0.0.1', database: 'postgres', user: 'cloud_test_bootstrap', ssl: false }
    const suffix = process.platform === 'win32' ? '.exe' : ''
    // stdio 'ignore' (as in shared-gpu-postgres.test.cjs): on Windows the postgres child inherits
    // piped handles and pg_ctl's spawnSync never returns (ETIMEDOUT) before any SQL runs.
    const run = (tool, args) => execFileSync(join(resolve(bin), tool + suffix), args,
      { windowsHide: true, timeout: 25_000, stdio: 'ignore' })
    const listener = createServer()
    const clients = []
    let started = false
    try {
      listener.listen(0, connection.host)
      await once(listener, 'listening')
      connection.port = listener.address().port
      await new Promise(done => listener.close(done))
      run('initdb', ['-A', 'trust', '-U', connection.user, '-D', data, '--locale=C', '--encoding=UTF8'])
      run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${connection.port}`, '-w', 'start'])
      started = true
      const setup = new Client(connection)
      clients.push(setup)
      await setup.connect()
      assert.equal(realpathSync((await setup.query('SHOW data_directory')).rows[0].data_directory), realpathSync(data))
      await setup.query(`CREATE ROLE cloud_ai_migrator NOLOGIN; CREATE ROLE cloud_ai_app LOGIN;
        CREATE ROLE cloud_ai_gpu_controller LOGIN NOINHERIT; CREATE ROLE cloud_ai_enroller LOGIN NOINHERIT;
        CREATE ROLE cloud_ai_broker LOGIN NOINHERIT;
        CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator; GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app;
        BEGIN; SET LOCAL ROLE cloud_ai_migrator;
        CREATE TABLE cloud_ai.pilot_migration_history (version text PRIMARY KEY, sha256 text NOT NULL)`)
      const migrations = pilotMigrationFiles()
      assert.match(migrations.at(-1).version, /010_pilot_enrollment_attestations\.sql$/)
      for (const { version, sql, checksum } of migrations) {
        assert.equal(checksum, hash(sql))
        await setup.query(sql)
        await setup.query('INSERT INTO cloud_ai.pilot_migration_history VALUES ($1,$2)', [version,checksum])
      }
      await setup.query('COMMIT')
      const controller = new Pool({ ...connection, user: 'cloud_ai_gpu_controller', max: 2 })
      const enroller = new Pool({ ...connection, user: 'cloud_ai_enroller', max: 2 })
      clients.push(controller,enroller)
      const transaction = pool => async action => {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const value = await action(client)
          await client.query('COMMIT')
          return value
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally { client.release() }
      }
      const authorizer = createPilotPermitAuthorizer(transaction(controller))
      const consume = createPilotPermitConsumer(transaction(enroller))
      const control = createPilotLogAttestationController(transaction(controller))
      const reader = createPilotLogAttestationReader(transaction(enroller))
      const workers = createWorkerGenerations({ transaction: transaction(enroller), resolveSecret: async () => Buffer.alloc(32) })
      const denied = { code: 'pilot_enrollment_denied' }
      const keySha256 = hash('attested key')
      const wrongKey = hash('wrong key')
      async function activate() {
        const binding = { organization: 'slipupclipz', project: 'default', leaseId: randomUUID(), groupId: randomUUID(),
          instanceId: randomUUID(), machineId: 'machine-one', generationId: randomUUID(), deadline: Date.now() + 120_000 }
        await workers.register({ generationId: binding.generationId, workerId: randomUUID(),
          podId: binding.instanceId, bootId: randomUUID() })
        await setup.query('UPDATE cloud_ai.shared_gpu SET state=$1', [{ spent: {}, disabled: false,
          lease: { id: binding.leaseId, phase: 'initializing', deadline: binding.deadline,
            startupDeadline: binding.deadline - 1000 },
          saladPilot: { consumed: true, binding } }])
        return binding
      }
      const binding = await activate()
      const signed = { binding, keySha256 }
      assert.equal(await control.reserve(binding, binding.deadline - 2000), false)
      assert.equal(await control.reserve(binding, binding.deadline - 1000), true)
      assert.equal(await reader.releaseChallenge(signed), null)
      await assert.rejects(authorizer(signed), denied)
      await assert.rejects(enroller.query('UPDATE cloud_ai.pilot_enrollment_attestations SET status = $1', ['active']), { code: '42501' })
      await assert.rejects(enroller.query('SELECT nonce FROM cloud_ai.pilot_enrollment_attestations'), { code: '42501' })
      await assert.rejects(enroller.query('SELECT cloud_ai.approve_pilot_log_enrollment(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)'), { code: '42501' })
      await assert.rejects(controller.query('SELECT cloud_ai.authorize_pilot_enrollment_008(NULL,NULL,NULL,NULL,NULL,NULL,NULL)'), { code: '42501' })
      assert.deepEqual((await Promise.all([control.approve(signed), control.approve(signed)])).sort(), [false,true])
      await assert.rejects(authorizer({ binding, keySha256: wrongKey }), denied)
      assert.equal(await reader.releaseChallenge({ binding, keySha256: wrongKey }), null)
      assert.equal(await reader.releaseChallenge({ binding: { ...binding, instanceId: randomUUID() }, keySha256 }), null)
      const challenge = await reader.releaseChallenge(signed)
      assert.notEqual(challenge.evidence, binding.leaseId)
      assert.match(challenge.nonce, /^[0-9a-f]{64}$/)
      const record = await reader.readAttestation(signed)
      assert.equal(challenge.evidence, record.attestationId)
      assert.deepEqual(record.binding, binding)
      assert.equal(record.expiresAt - record.issuedAt, 60_000)
      const redemption = { ...signed, nonceSha256: hash(challenge.nonce),
        evidenceSha256: hash(challenge.evidence), validUntil: record.expiresAt }
      const pin = hash('issued certificate pin')
      const insertCertificate = expires => enroller.query(`INSERT INTO cloud_ai.worker_certificates
        (pin,generation_id,secret_ref,expires_at) VALUES ($1,$2,'test',$3)`, [pin,binding.generationId,new Date(expires)])
      await assert.rejects(insertCertificate(binding.deadline), /pilot log certificate denied/)
      assert.equal(await consume({ ...redemption, keySha256: wrongKey }), false)
      assert.equal(await consume({ ...redemption, evidenceSha256: hash(randomUUID()) }), false)
      assert.deepEqual((await Promise.all([consume(redemption), consume(redemption)])).sort(), [false,true])
      assert.equal(await reader.releaseChallenge(signed), null)
      await assert.rejects(insertCertificate(binding.deadline + 1), /pilot log certificate denied/)
      await insertCertificate(binding.deadline)
      assert.equal((await control.enrollmentState(binding)).issued, true)
      assert.ok(await workers.lookup(pin))
      await setup.query("UPDATE cloud_ai.shared_gpu SET state = jsonb_set(state,'{saladPilot,worker}',$1)", [
        JSON.stringify({ hostGeneration: binding.generationId }),
      ])
      assert.deepEqual(await control.close(binding, true), { workerGeneration: binding.generationId })
      assert.equal(await workers.lookup(pin), null)
      await assert.rejects(authorizer(signed), denied)
      assert.equal(await consume(redemption), false)
      assert.equal((await enroller.query('SELECT status FROM cloud_ai.pilot_enrollment_attestations WHERE lease_id=$1',
        [binding.leaseId])).rows[0].status, 'compromised')

      const next = await activate()
      assert.equal(await control.reserve(next, next.deadline - 1000), true)
      assert.equal(await control.approve({ binding: next, keySha256 }), false)
      assert.equal(await control.approve({ binding: next, keySha256: wrongKey }), true)
      const second = await reader.releaseChallenge({ binding: next, keySha256: wrongKey })
      assert.ok(second)
      await control.close(next, false)
      assert.equal(await reader.releaseChallenge({ binding: next, keySha256: wrongKey }), null)
      assert.equal(await consume({ binding: next, keySha256: wrongKey, nonceSha256: hash(second.nonce),
        evidenceSha256: hash(second.evidence), validUntil: Date.now() + 30_000 }), false)
      await assert.rejects(authorizer({ binding: next, keySha256: wrongKey }), denied)

      const expired = await activate()
      const expiring = { binding: expired, keySha256: hash('expiring key') }
      assert.equal(await control.reserve(expired, expired.deadline - 1000), true)
      assert.equal(await control.approve(expiring), true)
      const past = await reader.releaseChallenge(expiring)
      await setup.query(`UPDATE cloud_ai.pilot_enrollment_attestations SET
        attested_at = clock_timestamp() - interval '62 seconds',
        approved_by_operator_at = clock_timestamp() - interval '62 seconds',
        expires_at = clock_timestamp() - interval '2 seconds' WHERE lease_id=$1`, [expired.leaseId])
      assert.equal(await reader.releaseChallenge(expiring), null)
      assert.equal(await control.approve(expiring), false)
      assert.equal(await consume({ ...expiring, nonceSha256: hash(past.nonce),
        evidenceSha256: hash(past.evidence), validUntil: Date.now() + 30_000 }), false)

      const legacy = await activate()
      const legacyNonce = await authorizer({ binding: legacy, keySha256 })
      assert.equal(await consume({ binding: legacy, keySha256, nonceSha256: hash(legacyNonce),
        evidenceSha256: hash('legacy identity proof'), validUntil: Date.now() + 30_000 }), true)
    } finally {
      await Promise.allSettled(clients.map(client => client.end()))
      // Match shared-gpu-postgres.test.cjs: a fast stop and retried removal so Windows file locks
      // cannot turn cleanup into an error that masks the real assertion outcome.
      try {
        if (started) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'])
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
      } catch (error) {
        // Never let cleanup mask the test body's real result; report it instead.
        console.error('cleanup failed: ' + (error?.code ?? 'unknown'))
      }
    }
  })
