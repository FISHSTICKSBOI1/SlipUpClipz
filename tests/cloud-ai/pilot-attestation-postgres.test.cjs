'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash, randomUUID, X509Certificate } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')
const { mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs')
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
  { skip: bin === undefined, timeout: 90_000 }, async t => {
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
    let server
    let serverExit
    try {
      listener.listen(0, connection.host)
      await once(listener, 'listening')
      connection.port = listener.address().port
      await new Promise(done => listener.close(done))
      run('initdb', ['-A', 'trust', '-U', connection.user, '-D', data, '--locale=C', '--encoding=UTF8'])
      if (process.platform === 'win32') {
        // Starting postgres directly works under restricted Windows tokens where pg_ctl start fails.
        server = spawn(join(resolve(bin), 'postgres.exe'), ['-D', data, '-h', connection.host, '-p', String(connection.port)],
          { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
        serverExit = once(server, 'close').catch(() => null)
        await new Promise((ready, reject) => {
          let log = ''
          const timer = setTimeout(() => reject(Error(`Disposable PostgreSQL startup timed out\n${log}`)), 10_000)
          serverExit.then(() => {
            clearTimeout(timer)
            reject(Error(`Disposable PostgreSQL exited during startup\n${log}`))
          })
          const checkReady = chunk => {
            log += chunk
            if (log.includes('database system is ready to accept connections')) {
              clearTimeout(timer)
              server.stderr.off('data', checkReady)
              server.stderr.resume()
              ready()
            }
          }
          server.stderr.setEncoding('utf8').on('data', checkReady)
        })
      } else {
        run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-h 127.0.0.1 -p ${connection.port}`, '-w', 'start'])
      }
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
      assert.match(migrations.at(-2).version, /011_pilot_enrollment_hardening\.sql$/)
      assert.match(migrations.at(-1).version, /012_pilot_running_anchor\.sql$/)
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
      const launcher = createWorkerGenerations({ transaction: transaction(controller), resolveSecret: async () => Buffer.alloc(32) })
      const denied = { code: 'pilot_enrollment_denied' }
      function certificate(name) {
        execFileSync(process.env.CLOUD_AI_TEST_OPENSSL ?? 'openssl', ['req','-x509','-newkey','ec',
          '-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1','-subj',`/CN=${name}`,
          '-addext','basicConstraints=critical,CA:FALSE','-keyout',`${name}.key`,'-out',`${name}.pem`],
        { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 5_000 })
        return new X509Certificate(readFileSync(join(root, `${name}.pem`)))
      }
      const approvedCert = certificate('approved')
      const wrongCert = certificate('wrong')
      const keyDigest = cert => hash(cert.publicKey.export({ type: 'spki', format: 'der' }))
      const keySha256 = keyDigest(approvedCert)
      const wrongKey = keyDigest(wrongCert)
      const register = binding => workers.register({ generationId: binding.generationId, workerId: randomUUID(),
        podId: binding.instanceId, bootId: randomUUID() })
      async function activate() {
        const binding = { organization: 'slipupclipz', project: 'default', leaseId: randomUUID(), groupId: randomUUID(),
          instanceId: randomUUID(), machineId: 'machine-one', generationId: randomUUID(), deadline: Date.now() + 120_000 }
        await setup.query('UPDATE cloud_ai.shared_gpu SET state=$1', [{ spent: {}, disabled: false,
          lease: { id: binding.leaseId, phase: 'initializing', deadline: binding.deadline,
            startupDeadline: binding.deadline - 1000 },
          saladPilot: { consumed: true, binding } }])
        return binding
      }
      const binding = await activate()
      const signed = { binding, keySha256 }
      const unreserved = { ...binding, generationId: randomUUID() }
      await register(unreserved)
      assert.equal(await control.reserve(binding, binding.deadline - 2000), false)
      await setup.query('BEGIN')
      try {
        await setup.query('SELECT pg_advisory_xact_lock(724192, 5)')
        await assert.rejects(control.reserve(binding, binding.deadline - 1000, { timeoutMs: 25 }), { code: '57014' })
      } finally { await setup.query('ROLLBACK') }
      assert.equal(await control.reserve(binding, binding.deadline - 1000), true)
      await assert.rejects(register({ ...binding, generationId: randomUUID() }), /pilot log generation denied/)
      await register(binding)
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
      const unissued = { status: 'active', expiresAt: record.expiresAt, issued: false,
        certificateExists: false, certificateExpiresAt: null, certificateRevoked: false }
      assert.deepEqual(await control.enrollmentState(binding), unissued)
      assert.equal(await control.enrollmentState({ ...binding, machineId: 'other-machine' }), null)
      const redemption = { ...signed, nonceSha256: hash(challenge.nonce),
        evidenceSha256: hash(challenge.evidence), validUntil: record.expiresAt }
      const pin = hash(approvedCert.raw)
      const insertCertificate = (expiresAt, cert = approvedCert, generationId = binding.generationId) => workers.enroll({
        generationId, certificate: cert.raw, secretRef: 'test', expiresAt,
      })
      await assert.rejects(enroller.query(`INSERT INTO cloud_ai.worker_certificates
        (pin,generation_id,secret_ref,expires_at) VALUES ($1,$2,'test',$3)`,
      [pin,binding.generationId,new Date(binding.deadline)]), { code: '42501' })
      await assert.rejects(insertCertificate(binding.deadline, approvedCert, unreserved.generationId), /pilot log certificate denied/)
      await assert.rejects(insertCertificate(binding.deadline), /pilot log certificate denied/)
      assert.equal(await consume({ ...redemption, keySha256: wrongKey }), false)
      assert.equal(await consume({ ...redemption, evidenceSha256: hash(randomUUID()) }), false)
      assert.deepEqual((await Promise.all([consume(redemption), consume(redemption)])).sort(), [false,true])
      assert.equal(await reader.releaseChallenge(signed), null)
      assert.deepEqual(await control.enrollmentState(binding), { ...unissued, status: 'consumed' })
      await assert.rejects(insertCertificate(binding.deadline + 1), /pilot log certificate denied/)
      await assert.rejects(insertCertificate(binding.deadline, wrongCert), /pilot log certificate denied/)
      assert.equal(await insertCertificate(binding.deadline), pin)
      const issued = { ...unissued, status: 'consumed', issued: true, certificateExists: true,
        certificateExpiresAt: binding.deadline }
      assert.deepEqual(await control.enrollmentState(binding), issued)
      const credential = await workers.lookup(pin)
      assert.ok(credential)
      const launch = { jobId: randomUUID(), executionId: randomUUID(), workerId: credential.id, epoch: randomUUID(),
        fingerprint: hash('launch'), hostGeneration: binding.generationId }
      await setup.query(`INSERT INTO cloud_ai.controller_executions
        (job_id,execution_id,worker_id,epoch,fingerprint,host_generation,state,authorization_until,cancel_requested,cleanup_pending)
        VALUES ($1,$2,$3,$4,$5,$6,'running',$7,false,false)`,
      [launch.jobId,launch.executionId,launch.workerId,launch.epoch,launch.fingerprint,launch.hostGeneration,binding.deadline])
      assert.equal(await launcher.authorizeLaunch(launch), true)
      for (const status of ['revoked', 'compromised']) {
        await setup.query('UPDATE cloud_ai.pilot_enrollment_attestations SET status=$1 WHERE lease_id=$2', [status,binding.leaseId])
        assert.equal(await workers.lookup(pin), null)
        assert.equal(await launcher.authorizeLaunch(launch), false)
      }
      await setup.query("UPDATE cloud_ai.pilot_enrollment_attestations SET status='consumed' WHERE lease_id=$1", [binding.leaseId])
      const expiredAt = Date.now() - 1000
      await setup.query('UPDATE cloud_ai.worker_certificates SET enrolled_at=$1, expires_at=$2 WHERE pin=$3',
        [new Date(expiredAt - 1000), new Date(expiredAt), pin])
      const expiredState = { ...issued, issued: false, certificateExpiresAt: expiredAt }
      assert.deepEqual(await control.enrollmentState(binding), expiredState)
      await setup.query('UPDATE cloud_ai.worker_certificates SET revoked_at=clock_timestamp() WHERE pin=$1', [pin])
      assert.deepEqual(await control.enrollmentState(binding), { ...expiredState, certificateRevoked: true })
      await setup.query('UPDATE cloud_ai.pilot_log_enrollment_runs SET closed_at=clock_timestamp() WHERE lease_id=$1',
        [binding.leaseId])
      assert.equal((await enroller.query('SELECT invalidated_at FROM cloud_ai.worker_generations WHERE generation_id=$1',
        [binding.generationId])).rows[0].invalidated_at, null)
      assert.equal(await workers.lookup(pin), null)
      assert.equal(await workers.forInstance(binding.instanceId), null)
      assert.equal(await launcher.authorizeLaunch(launch), false)
      await setup.query("UPDATE cloud_ai.shared_gpu SET state = jsonb_set(state,'{saladPilot,worker}',$1)", [
        JSON.stringify({ hostGeneration: binding.generationId }),
      ])
      assert.deepEqual(await control.close(binding, true), { workerGeneration: binding.generationId })
      for (const role of ['cloud_ai_migrator','cloud_ai_enroller','cloud_ai_gpu_controller','cloud_ai_app','cloud_ai_broker']) {
        await setup.query(`SET ROLE ${role}`)
        try {
          const code = ['cloud_ai_migrator','cloud_ai_enroller'].includes(role) ? 'P0001' : '42501'
          for (const value of ['NULL', 'clock_timestamp()']) {
            await assert.rejects(setup.query(`UPDATE cloud_ai.worker_generations SET invalidated_at=${value}
              WHERE generation_id=$1`, [binding.generationId]), { code })
          }
        } finally { await setup.query('RESET ROLE') }
      }
      await assert.rejects(setup.query('UPDATE cloud_ai.worker_generations SET invalidated_at=NULL'), /invalidation is irreversible/)
      assert.equal(await workers.lookup(pin), null)
      await assert.rejects(authorizer(signed), denied)
      assert.equal(await consume(redemption), false)
      assert.equal((await enroller.query('SELECT status FROM cloud_ai.pilot_enrollment_attestations WHERE lease_id=$1',
        [binding.leaseId])).rows[0].status, 'compromised')

      const next = await activate()
      assert.equal(await control.reserve(next, next.deadline - 1000), true)
      await register(next)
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
      await register(expired)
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
      await register(legacy)
      const legacyNonce = await authorizer({ binding: legacy, keySha256 })
      assert.equal(await consume({ binding: legacy, keySha256, nonceSha256: hash(legacyNonce),
        evidenceSha256: hash('legacy identity proof'), validUntil: Date.now() + 30_000 }), true)
      assert.ok(await workers.lookup(await insertCertificate(legacy.deadline, wrongCert, legacy.generationId)))
      await t.test('Step 5 anchor is one-shot and serialized with close, with DB permit and certificate bounds', async () => {
        const windows = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs').step5Windows
        async function reserve() {
          const run = await activate()
          run.deadline = Date.now() + windows.hardCeilingMs
          await setup.query('UPDATE cloud_ai.shared_gpu SET state=$1', [{ spent: {}, disabled: false,
            lease: { id: run.leaseId, phase: 'initializing', deadline: run.deadline, startupDeadline: run.deadline },
            saladPilot: { consumed: false, binding: run } }])
          assert.equal(await control.reserveRunningAnchor(run), true)
          return run
        }
        const claim = () => setup.query("UPDATE cloud_ai.shared_gpu SET state=jsonb_set(state,'{saladPilot,consumed}','true')")
        const sight = run => ({ start: Date.now() - 1_000, at: Date.now(), monotonicAt: 12345.67,
          instanceId: run.instanceId, machineId: run.machineId })
        const run = await reserve()
        const cert = certificate('anchored')
        const approval = { binding: run, keySha256: keyDigest(cert) }
        assert.equal(await control.latchRunningAnchor(run, sight(run)), null)
        await claim()
        await register(run)
        assert.equal(await control.approve(approval), false)
        const observed = sight(run)
        const attempts = await Promise.all([control.latchRunningAnchor(run, observed),
          control.latchRunningAnchor(run, { ...observed, machineId: 'other-machine' })])
        assert.equal(attempts.filter(Boolean).length, 1)
        const { attestationCutoff, runDeadline } = attempts.find(Boolean)
        assert.equal(attestationCutoff, observed.at + windows.attestationMs)
        assert.equal(runDeadline, Math.floor((attestationCutoff + windows.runTailMs) / 1000) * 1000)
        const winningMachine = attempts[0] ? run.machineId : 'other-machine'
        const { rows: [anchor] } = await setup.query(`SELECT start_requested_at,running_at,running_monotonic,
          running_instance,running_machine FROM cloud_ai.pilot_log_enrollment_runs WHERE lease_id=$1`, [run.leaseId])
        assert.deepEqual(anchor, { start_requested_at: String(observed.start), running_at: String(observed.at),
          running_monotonic: observed.monotonicAt, running_instance: run.instanceId, running_machine: winningMachine })
        assert.equal(await control.approve({ ...approval, binding: { ...run, machineId: 'wrong-machine' } }), false)
        approval.binding = { ...run, machineId: winningMachine }
        // Move A near the current time in the disposable DB to exercise permit clamping without a five-minute wait.
        const cutoff = Date.now() + 20_000
        await setup.query('UPDATE cloud_ai.pilot_log_enrollment_runs SET attestation_cutoff=$1 WHERE lease_id=$2',
          [cutoff, run.leaseId])
        assert.equal(await control.approve(approval), true)
        const permit = await reader.readAttestation(approval)
        assert.equal(permit.expiresAt, cutoff)
        const { rows: [storedPermit] } = await setup.query(
          'SELECT expires_at FROM cloud_ai.pilot_enrollment_permits WHERE lease_id=$1', [run.leaseId])
        assert.equal(storedPermit.expires_at.getTime(), cutoff)
        const { evidence, nonce } = await reader.releaseChallenge(approval)
        const redeem = { ...approval, nonceSha256: hash(nonce), evidenceSha256: hash(evidence), validUntil: cutoff }
        assert.equal(await consume(redeem), true)
        await assert.rejects(insertCertificate(runDeadline + 1, cert, run.generationId), /pilot log certificate denied/)
        // Isolate the A fence while the already-issued, consumed permit still has time left.
        await setup.query('UPDATE cloud_ai.pilot_log_enrollment_runs SET attestation_cutoff=$1 WHERE lease_id=$2',
          [Date.now() - 1, run.leaseId])
        assert.equal(await consume(redeem), false)
        assert.equal(await control.approve(approval), false)
        await assert.rejects(insertCertificate(runDeadline, cert, run.generationId), /pilot log certificate denied/)
        await setup.query('UPDATE cloud_ai.pilot_log_enrollment_runs SET attestation_cutoff=$1 WHERE lease_id=$2',
          [cutoff, run.leaseId])
        assert.equal(await insertCertificate(runDeadline, cert, run.generationId), hash(cert.raw))

        const racing = await reserve()
        await claim()
        await Promise.all([control.close(racing, false), control.latchRunningAnchor(racing, sight(racing))])
        assert.equal(await control.latchRunningAnchor(racing, sight(racing)), null)
        const { rows: [closed] } = await setup.query(
          'SELECT closed_at FROM cloud_ai.pilot_log_enrollment_runs WHERE lease_id=$1', [racing.leaseId])
        assert.ok(closed.closed_at)
      })
    } finally {
      await Promise.allSettled(clients.map(client => client.end()))
      // Match shared-gpu-postgres.test.cjs: a fast stop and retried removal so Windows file locks
      // cannot turn cleanup into an error that masks the real assertion outcome.
      try {
        if (started) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'])
      } catch (error) {
        console.error('cleanup failed: ' + (error?.code ?? 'unknown'))
      } finally {
        if (server) {
          if (server.exitCode === null) server.kill()
          await serverExit
        }
        try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) }
        catch (error) { console.error('cleanup failed: ' + (error?.code ?? 'unknown')) }
      }
    }
  })
