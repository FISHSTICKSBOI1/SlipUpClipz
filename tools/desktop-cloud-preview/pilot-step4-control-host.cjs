'use strict'

const { execFileSync, spawn } = require('node:child_process')
const { X509Certificate, createHash, createHmac, createPrivateKey, generateKeyPairSync,
  pbkdf2Sync, randomBytes, randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { Client, Pool } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { pilotMigrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
const { createWorkerGenerations } = require('../../netlify/lib/cloud-ai/pg/worker-generations.cjs')
const { createPilotPermitConsumer } = require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-permits.cjs')
const { createPilotLogAttestationController, createPilotLogAttestationReader } =
  require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-attestations.cjs')
const { createWorkerEnrollmentListener, createWorkerTlsServer } = require('../../netlify/lib/cloud-ai/provider/worker-tls.cjs')
const { createPilotEnrollmentRoute } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment-route.cjs')
const { createSaladPilotAuthority } = require('../../netlify/lib/cloud-ai/provider/salad-authority.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { step4Environment, step5Admission, step5Windows, matchesLogPilot, singleRunning, readLogItems } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { createStep5Job, fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { createStep6Job } = require('../../netlify/lib/cloud-ai/provider/step6-job.cjs')
const { seedStep6Fixture, startStep6Desktop } = require('../../netlify/lib/cloud-ai/step6-desktop.cjs')
const { saladApi, step4Target, step5Target, promptStep4Tokens } = require('./salad-pilot-group.cjs')
const { runCli: supervisorCli, createSaladEnrollmentInventory, inventoryFailure, setupFailure } = require('./salad-step3-supervisor.cjs')
const { enableReceiptRecovery, recoverReceipt } = require('./step6-receipt-recovery.cjs')

/**
 * Live setup heartbeat in the supervisor's format (ms timestamp in OUT_DIR/heartbeat). Codex review:
 * it stops at `until` (the startup deadline) so a stalled prompt or boot goes stale for the guard, and
 * compose stops it before handing over to the supervisor, which owns the heartbeat from then on.
 */
function startSetupHeartbeat(outDir, { until, write = writeFileSync, now = Date.now, intervalMs = 10_000,
  inspect = lstatSync } = {}) {
  if (typeof outDir !== 'string' || !outDir || !Number.isSafeInteger(until)) {
    throw setupFailure('RUN_BINDING', Error('output directory'))
  }
  const file = join(outDir, 'heartbeat')
  let existing = null
  try { existing = inspect(file) } catch (error) { if (error?.code !== 'ENOENT') throw setupFailure('RUN_BINDING', error) }
  // Never write through a link to another file (e.g. a planted receipt or evidence file).
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw setupFailure('RUN_BINDING', Error('heartbeat file'))
  let timer
  const beat = () => {
    const at = now()
    if (at >= until) return clearInterval(timer)
    try { write(file, String(at)) } catch { /* guard treats a stale beat as dead */ }
  }
  timer = setInterval(beat, intervalMs)
  timer.unref?.()
  beat()
  return () => clearInterval(timer)
}

const host = '127.0.0.1'
const suffix = process.platform === 'win32' ? '.exe' : ''
const groupName = /^slipupclipz-cloud-desktop-synthetic-step4-[0-9a-f]{6}$/
const database = 'slipupclipz_cloud_ai'
const bootstrap = 'cloud_ai_pilot_bootstrap'
const roles = ['cloud_ai_app', 'cloud_ai_gpu_controller', 'cloud_ai_enroller', 'cloud_ai_broker']
const controllerRole = 'cloud_ai_gpu_controller'
const enrollerRole = 'cloud_ai_enroller'
const runTool = (tool, args, options) => execFileSync(tool, args,
  { windowsHide: true, stdio: 'ignore', timeout: 25_000, ...options })
const close = server => new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()))

function scramVerifier(password) {
  const salt = randomBytes(16)
  const key = pbkdf2Sync(password, salt, 4096, 32, 'sha256')
  const mac = label => createHmac('sha256', key).update(label).digest()
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' +
    createHash('sha256').update(mac('Client Key')).digest('base64') + ':' + mac('Server Key').toString('base64')
}

async function startPilotPostgres({ root, pgBin, pgPort = 45483, cleanup, step6Deadline, preserveLedger }) {
  // Use the existing isolated-pilot migration manifest against a new cluster.
  // The legacy pilot-postgres CLI verifies a fixed seven-migration cluster and stops it.
  const scratch = mkdtempSync(join(root, 'step4-pg-'))
  const data = join(scratch, 'data')
  const passwordFile = join(scratch, 'bootstrap.tmp')
  const passwords = Object.fromEntries([bootstrap, ...roles].map(role => [role, randomBytes(32).toString('hex')]))
  const tool = name => join(pgBin, name + suffix)
  const pgctl = args => runTool(tool('pg_ctl'), ['-D', data, '-t', '15', '-w', ...args])
  cleanup.push(() => {
    if (preserveLedger?.()) return
    if (existsSync(join(data, 'postmaster.pid'))) throw Error('PostgreSQL still running')
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  })
  writeFileSync(passwordFile, passwords[bootstrap] + '\n', { flag: 'wx', mode: 0o600 })
  try {
    runTool(tool('initdb'), ['-D', data, '-U', bootstrap, '-A', 'scram-sha-256',
      '--pwfile=' + passwordFile, '--locale=C', '--encoding=UTF8'])
  } finally { rmSync(passwordFile, { force: true }) }

  let child, exited
  cleanup.push(async () => {
    if (preserveLedger?.()) { child?.unref(); return }
    if (existsSync(join(data, 'postmaster.pid'))) pgctl(['-m', 'fast', 'stop'])
    if (exited) await exited
  })
  if (process.platform === 'win32') {
    child = spawn(tool('postgres'), ['-D', data, '-h', host, '-p', String(pgPort), '-c', 'log_statement=none'],
      { windowsHide: true, stdio: 'ignore' })
    exited = once(child, 'exit')
    exited.catch(() => {})
  } else {
    pgctl(['-l', join(scratch, 'postgres.log'), '-o', '-h ' + host + ' -p ' + pgPort + " -k '' -c log_statement=none", 'start'])
  }

  const config = { host, port: pgPort, ssl: false, connectionTimeoutMillis: 1000, query_timeout: 5000,
    options: '-c search_path=pg_catalog' }
  const connect = async (db, work) => {
    const client = new Client({ ...config, user: bootstrap, database: db, password: passwords[bootstrap] })
    try { await client.connect(); return await work(client) }
    finally { await client.end() }
  }
  const readyUntil = Date.now() + 15_000
  for (;;) {
    if (child && child.exitCode !== null) throw Error('PostgreSQL exited')
    try {
      await connect('postgres', async client => {
        const { rows: [row] } = await client.query(`SELECT current_setting('data_directory') AS data,
          current_setting('listen_addresses') AS host, current_setting('server_version_num')::int/10000 AS major`)
        if (realpathSync(row.data) !== realpathSync(data) || row.host !== host || row.major !== 17) throw Error('cluster')
        const { rows } = await client.query('SELECT auth_method,error FROM pg_hba_file_rules')
        if (!rows.length || rows.some(row => row.auth_method !== 'scram-sha-256' || row.error)) throw Error('cluster auth')
      })
      break
    } catch (error) {
      if (Date.now() >= readyUntil || !['ECONNREFUSED', '57P03'].includes(error.code)) throw error
      await delay(100)
    }
  }

  await connect('postgres', async client => {
    await client.query('REVOKE CONNECT,TEMPORARY ON DATABASE postgres,template0,template1 FROM PUBLIC')
    await client.query('CREATE ROLE cloud_ai_migrator NOLOGIN NOINHERIT')
    for (const role of roles) {
      await client.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
        NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4 PASSWORD '${scramVerifier(passwords[role])}'`)
    }
    await client.query('CREATE DATABASE slipupclipz_cloud_ai OWNER cloud_ai_migrator')
    await client.query('REVOKE ALL ON DATABASE slipupclipz_cloud_ai FROM PUBLIC')
    await client.query('GRANT CONNECT ON DATABASE slipupclipz_cloud_ai TO ' + roles.join(','))
  })
  await connect(database, async client => {
    await client.query(`CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator;
      GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app;
      BEGIN; SET LOCAL ROLE cloud_ai_migrator;
      CREATE TABLE cloud_ai.pilot_migration_history (version text PRIMARY KEY, sha256 text NOT NULL)`)
    for (const { version, sql, checksum } of pilotMigrationFiles()) {
      await client.query(sql)
      await client.query('INSERT INTO cloud_ai.pilot_migration_history VALUES ($1,$2)', [version, checksum])
    }
    if (step6Deadline !== undefined) await seedStep6Fixture(client, step6Deadline)
    await client.query('COMMIT')
  })

  const transactions = [controllerRole, enrollerRole].map(user => {
    const pool = new Pool({ ...config, user, database, password: passwords[user], max: 4 })
    pool.on('error', () => {})
    cleanup.push(() => pool.end())
    return async work => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const result = await work(client)
        await client.query('COMMIT')
        return result
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally { client.release() }
    }
  })
  const result = { controllerTransaction: transactions[0], enrollerTransaction: transactions[1] }
  if (step6Deadline === undefined) return result
  const roleConfig = user => ({ ...config, user, database, password: passwords[user], max: 4 })
  const broker = new Pool(roleConfig('cloud_ai_broker'))
  broker.on('error', () => {})
  cleanup.push(() => broker.end())
  return { ...result, data, appConfig: { ...roleConfig('cloud_ai_app'), max: 3 },
    brokerQuery: (sql, args) => broker.query(sql, args) }
}

function pilotTls(directory, expectedCa) {
  const caFile = join(directory, 'ca.pem')
  const ca = readFileSync(caFile, 'utf8')
  const cert = readFileSync(join(directory, 'server.pem'), 'utf8')
  const key = readFileSync(join(directory, 'server.key'))
  const caKey = join(directory, 'ca.key')
  const issuer = new X509Certificate(ca)
  const leaf = new X509Certificate(cert)
  const now = Date.now()
  if (ca !== expectedCa || !issuer.ca || leaf.ca || !leaf.checkIssued(issuer) || !leaf.verify(issuer.publicKey) ||
      leaf.checkIP(host) !== host ||
      !leaf.checkPrivateKey(createPrivateKey(key)) || !issuer.checkPrivateKey(createPrivateKey(readFileSync(caKey))) ||
      [issuer, leaf].some(cert => now < Date.parse(cert.validFrom) || now >= Date.parse(cert.validTo))) throw Error('pilot TLS')
  return { ca, cert, key, caFile, caKey }
}

function certificateSigner({ root, openssl, tls }) {
  return ({ publicKey, expiresAt }, { signal }) => {
    signal.throwIfAborted()
    const scratch = mkdtempSync(join(root, 'step4-cert-'))
    try {
      const pub = join(scratch, 'worker.pub')
      const cert = join(scratch, 'worker.pem')
      const ext = join(scratch, 'client.ext')
      writeFileSync(pub, publicKey.export({ type: 'spki', format: 'pem' }))
      writeFileSync(ext, 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n')
      const end = new Date(expiresAt).toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z'
      runTool(openssl, ['x509', '-new', '-force_pubkey', pub, '-subj', '/CN=SlipUpClipz Step 4 Worker',
        '-CA', tls.caFile, '-CAkey', tls.caKey, '-set_serial', '0x' + randomBytes(16).toString('hex'),
        '-not_after', end, '-extfile', ext, '-out', cert], { timeout: 3000 })
      const certificate = readFileSync(cert, 'utf8')
      if (!new X509Certificate(certificate).verify(new X509Certificate(tls.ca).publicKey)) throw Error('pilot issuer')
      return { certificate, caChain: tls.ca }
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  }
}

async function startControlHost({ root, pgBin, pgPort, workerPort = 45485, enrollmentPort = 45489,
  tls, signCertificate, target, binding, startupDeadline, syntheticPolicy, readInventory, readExecutionLogs, armIsCurrent,
  watchdogPublicKey, profile = target.profile, desktopPort, desktopSession }) {
  const cleanup = []
  let preserveLedger = false
  async function stop() {
    const errors = []
    for (const task of cleanup.splice(0).reverse()) {
      try { await task() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, 'Control host cleanup failed')
  }
  try {
    const step6 = profile === 'step6'
    if (step6 && target.profile !== 'step5') throw Error('step6 worker profile')
    const { controllerTransaction, enrollerTransaction, appConfig, brokerQuery, data } = await startPilotPostgres({
      root, pgBin, pgPort, cleanup,
      ...(step6 && { step6Deadline: binding.deadline, preserveLedger: () => preserveLedger }),
    })
    const controller = createPilotLogAttestationController(controllerTransaction)
    const reader = createPilotLogAttestationReader(enrollerTransaction)
    const secretRef = 'step4-enrollment-rehearsal'
    const secret = randomBytes(32)
    cleanup.push(() => secret.fill(0))
    const workers = createWorkerGenerations({ transaction: enrollerTransaction,
      resolveSecret: async ref => ref === secretRef ? Buffer.from(secret) : null })
    const authority = createSaladPilotAuthority({ armIsCurrent, resolveWorker: workers.forInstance,
      readRetirement: async () => null, watchdogPublicKey, repository: {
        sharedGpuTransaction: work => controllerTransaction(async db => {
          const { rows: [row] } = await db.query('SELECT state, clock_timestamp() AS at FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE')
          const value = await work(row.state, { at: row.at.getTime() })
          if (value === true) await db.query('UPDATE cloud_ai.shared_gpu SET state=$1 WHERE singleton', [row.state])
          return value
        }),
      },
    })
    await controllerTransaction(db => db.query('UPDATE cloud_ai.shared_gpu SET state=$1 WHERE singleton', [{
      spent: {}, disabled: false, lease: { id: binding.leaseId, phase: 'initializing', deadline: binding.deadline, startupDeadline },
    }]))
    const arm = { group: target.group, groupId: binding.groupId, leaseId: binding.leaseId,
      image: target.image, deadline: binding.deadline, hourlyMicros: target.hourlyMicros }
    const step5 = target.profile === 'step5'
    const completionEvidence = join(root, `enrollment-complete-${randomUUID()}.jsonl`)
    const evidenceFd = openSync(completionEvidence, 'wx', 0o600)
    cleanup.push(() => closeSync(evidenceFd))
    let activeBinding
    let driftCause = null
    const options = { tls, binding: { ...binding, instanceId: binding.generationId }, target, syntheticOnly: true,
      syntheticPolicy, workers, secretRef, signCertificate, consume: createPilotPermitConsumer(enrollerTransaction),
      recordCompletion: record => writeFileSync(evidenceFd, JSON.stringify(record) + '\n'),
      async readInventory(options) {
        if (!await authority.supervisionIsCurrent(arm, options.signal)) throw Error('guard')
        if (!step5 || !activeBinding) return await readInventory(options)
        if (driftCause) throw Error('attestation drift')
        let snapshot, running
        try {
          snapshot = await readInventory(options)
        } catch (error) {
          driftCause ??= inventoryFailure(error, options.signal)
          throw error
        }
        try { running = singleRunning(snapshot) }
        catch (error) { driftCause ??= 'instance_mismatch'; throw error }
        try {
          if (!matchesLogPilot(snapshot.record, target, binding.leaseId)) driftCause ??= 'profile_mismatch'
          else if (running?.instanceId !== activeBinding.instanceId || running.machineId !== activeBinding.machineId) {
            driftCause ??= 'instance_mismatch'
          }
        } catch (error) {
          driftCause ??= 'profile_mismatch'
          throw error
        }
        if (driftCause) throw Error('attestation drift')
        return snapshot
      },
      reader: { readAttestation: async () => null, releaseChallenge: async () => null } }
    const enrollment = createWorkerEnrollmentListener(options)
    let activeRoute
    const boot = await listen(onReady => {
      const server = enrollment.listen(enrollmentPort, onReady)
      // The existing listener owns TLS, limits and loopback binding. Replace its
      // fixed handler with a dispatcher so early challenges get the same denial.
      const [waitingRoute] = server.listeners('request')
      server.removeListener('request', waitingRoute)
      server.on('request', (req, res) => (activeRoute ?? waitingRoute)(req, res))
      return server
    })
    const closeEnrollment = trackedClose(boot)
    cleanup.push(step6 ? closeEnrollment : () => close(boot))
    const jobOptions = { root, syntheticPolicy, readInventory: options.readInventory,
      readExecutionLogs, lookup: workers.lookup, group: target.group }
    const step6Job = step6 ? createStep6Job({ ...jobOptions, deadline: binding.deadline }) : undefined
    if (step6Job) {
      const forgetRecovery = enableReceiptRecovery(step6Job.directory, appConfig, data)
      cleanup.push(async () => {
        const prepared = join(step6Job.directory, 'receipt-prepared.json')
        try {
          await step6Job.stop()
          if (existsSync(prepared)) await recoverReceipt(step6Job.directory)
          if (existsSync(prepared)) throw Error('step6 settlement unconfirmed')
          forgetRecovery()
        } catch (error) {
          preserveLedger = true
          throw error
        }
      })
    }
    const job = step6Job?.pilot ?? (step5 ? createStep5Job(jobOptions) : undefined)
    const { server: worker } = createWorkerTlsServer({ tls, lookup: workers.lookup, clientKey: secret,
      // The pilot media routes own the Step 5 execution. Neither rehearsal accepts controller frames.
      repository: { apply() { throw Error(step5 ? 'step5 pilot routes only' : 'enrollment rehearsal only') } },
      verifyTermination: async () => false, pilot: job })
    await listen(onReady => worker.listen(workerPort, host, onReady))
    const closeWorker = trackedClose(worker)
    cleanup.push(step6 ? closeWorker : () => close(worker))
    const desktop = step6Job && await startStep6Desktop({ tls, port: desktopPort, job: step6Job,
      syntheticPolicy, deadline: binding.deadline, appConfig, brokerQuery, cleanup, session: desktopSession })
    let retiring
    let retirementStarted = false
    function retireWorker() {
      return retiring ??= Promise.all([closeWorker(), closeEnrollment(), step6Job.stop()])
    }
    return { enrollmentPort: boot.address().port, workerPort: worker.address().port, controller, authority, workers, stop, inventoryDrifted: () => driftCause, verifiedResult: job?.verified, completionEvidence,
      ...(step6 && { desktopPort: desktop.port, pendingConfirmed: desktop.pending.confirmed,
        shouldStop: desktop.pending.shouldStop,
        pendingShouldInterrupt: () => !retirementStarted && desktop.pending.shouldStop(),
        observeSupervisor(observation) {
          if (observation.phase === 'stopping') retirementStarted = true
          desktop.pending.observe(observation)
          step6Job.observe(observation)
          if (retirementStarted) void retireWorker().catch(() => {})
        },
        async openRetrieval(at) {
          await retireWorker()
          await desktop.pending.settle()
          if (desktop.pending.shouldStop()) return () => 0
          desktop.retire(at)
          return desktop.remaining
        },
      }),
      lastDenialReason: job?.lastDenialReason,
      async prepareGeneration(current, { signal, timeoutMs } = {}) {
        if (activeRoute || !['organization', 'project', 'groupId', 'leaseId', 'generationId', 'deadline']
          .every(field => current[field] === binding[field])) throw Error('generation binding')
        const workerId = randomUUID()
        await workers.register({ generationId: binding.generationId, workerId,
          podId: current.instanceId, bootId: randomUUID() }, { signal, timeoutMs })
        signal?.throwIfAborted()
        job?.bind(current, workerId)
        activeBinding = step5 ? Object.freeze({ ...current }) : current
        activeRoute = createPilotEnrollmentRoute({ ...options, binding: current, reader: {
          readAttestation: reader.readAttestation,
          async releaseChallenge(input, options) {
            if (!await authority.supervisionIsCurrent(arm, options.signal)) return null
            return await reader.releaseChallenge(input, options)
          },
        } })
      } }
  } catch (error) {
    await stop()
    throw error
  }
}

function trackedClose(server) {
  let closing
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  return () => {
    if (!closing) {
      closing = close(server)
      for (const socket of sockets) socket.destroy()
    }
    return closing
  }
}

function listen(start) {
  return new Promise((ok, fail) => {
    const server = start(() => { server.removeListener('error', fail); ok(server) })
    server.once('error', fail)
  })
}

function prepare(root, tlsDirectory, enrollHost, workerHost, minutes, profile) {
  // Live step 3 runs spent 7-10 min downloading the image (unbilled) before the container started,
  // so the enrollment window must cover the download. Up to 18 min; deadline = startup + 2 min.
  const step5 = profile === 'step5' || profile === 'step6'
  if (!step5 && (!Number.isInteger(minutes) || minutes < 3 || minutes > 18)) throw Error('startup minutes')
  const tlsDir = realpathSync(tlsDirectory)
  const now = Date.now()
  const params = { group: 'slipupclipz-cloud-desktop-synthetic-' + (step5 ? 'step5' : profile) + '-' + randomBytes(3).toString('hex'), leaseId: randomUUID(),
    generationId: randomUUID(), startupDeadline: now + minutes * 60_000,
    // The worker credential has a ten-minute validity cap and whole-second expiry.
    deadline: Math.floor(now / 1000) * 1000 + (minutes + 2) * 60_000,
    enrollHost, workerHost, tlsDir, caPem: readFileSync(join(tlsDir, 'ca.pem'), 'utf8') }
  if (step5) {
    params.preparedAt = now
    params.admissionExpiresAt = now + step5Windows.admissionMs
    params.startupDeadline = now + step5Windows.workerCeilingMs
    delete params.deadline
    if (profile === 'step6') params.profile = profile
  }
  step4Environment(params)
  pilotTls(tlsDir, params.caPem)
  mkdirSync(root, { mode: 0o700 })
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(join(root, 'retirement-private.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  writeFileSync(join(root, 'retirement-public.pem'), publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' })
  writeFileSync(join(root, 'params.json'), JSON.stringify(params) + '\n', { flag: 'wx' })
}

async function runCli(args, { profile = 'step4', desktopSession, onVerifiedRetirement } = {}) {
  const step6 = profile === 'step6'
  const step5 = step6 || profile === 'step5'
  const label = step6 ? 'SALAD_STEP6' : step5 ? 'SALAD_STEP5' : 'SALAD_STEP4'
  const [action, directory, ...rest] = args
  const root = resolve(directory)
  if (action === 'prepare') {
    const [tlsDir, enrollHost, workerHost, minutes] = rest
    prepare(root, tlsDir, enrollHost, workerHost, Number(minutes), profile)
    console.log(`PASS ${label}_PREPARE`)
    return 0
  }

  const params = JSON.parse(readFileSync(join(root, 'params.json'), 'utf8'))
  if ((step6 || params.profile === 'step6') && (!step6 || params.profile !== 'step6' || !desktopSession)) {
    throw Error('step6 pending session required')
  }
  if (!(step5 ? /^slipupclipz-cloud-desktop-synthetic-step5-[0-9a-f]{6}$/ : groupName).test(params.group)) throw Error('group')
  step4Environment(params)
  const admissionFile = join(root, 'run-admission.json')
  if (step5 && action === 'admit') {
    const admission = step5Admission(params, Date.now())
    writeFileSync(admissionFile, JSON.stringify(admission) + '\n', { flag: 'wx', mode: 0o600 })
    return 0
  }
  if (step5 && action !== 'run') throw Error('action')
  const admission = step5 ? JSON.parse(readFileSync(admissionFile, 'utf8')) : null
  if (step5 && admission.deadline !== step5Admission(params, admission.admittedAt).deadline) throw Error('run binding')
  const deadline = step5 ? admission.deadline : params.deadline
  const startupDeadline = step5 ? deadline : params.startupDeadline
  const setupDeadline = step5 ? admission.admittedAt + step5Windows.setupMs : startupDeadline
  const emergency = join(root, 'emergency-requested')
  const guard = join(root, 'guard-heartbeat')
  const pgBin = join(process.env.ProgramFiles, 'PostgreSQL', '17', 'bin')
  const watchdogPublicKey = readFileSync(join(root, 'retirement-public.pem'))
  const openssl = realpathSync(rest.shift())
  // Attempt 3: the launcher guard allows 180 s before the FIRST heartbeat, but the supervisor only beats
  // after the masked token prompts and host boot. Beat from the start of live setup so the guard's
  // existing 90 s stale-heartbeat rule watches this process instead. Nothing billable precedes Start.
  // The setup beat ends at the startup deadline and is stopped before the supervisor takes over, so it
  // never covers Start, supervision or host cleanup (Codex review P1/P2).
  async function compose(invocation, execute) {
    const stopBeat = action === 'run'
      ? startSetupHeartbeat(invocation.outDir, { until: setupDeadline }) : () => {}
    try { return await composeSteps(invocation, execute, stopBeat) }
    finally { stopBeat() }
  }
  async function composeSteps(invocation, execute, stopBeat) {
    const live = action === 'run'
    if (live && existsSync(emergency)) throw setupFailure('EMERGENCY', Error('emergency'))
    if (live && (params.group !== invocation.group || params.leaseId !== invocation.leaseId ||
        setupDeadline <= Date.now())) throw setupFailure('RUN_BINDING', Error('run binding'))
    let hashes = {}
    if (live) {
      try { hashes = await promptStep4Tokens(undefined, { hashesOnly: true,
        ...(step5 && { signal: AbortSignal.timeout(Math.max(1, setupDeadline - Date.now())) }) }) }
      catch (error) { throw setupFailure('TOKEN_INPUT', error) }
      // Skip host boot if the guard fired while the operator was typing. The setup beat keeps the guard's
      // no-heartbeat rule from bounding the prompts, so the startup deadline bounds them instead.
      if (existsSync(emergency)) throw setupFailure('EMERGENCY', Error('emergency'))
      if (setupDeadline <= Date.now()) throw setupFailure('RUN_BINDING', Error('startup deadline'))
    }
    const groupId = invocation?.groupId ?? params.leaseId
    let target, syntheticPolicy, binding, tls
    try {
      target = { ...(step5 ? step5Target(params, hashes, groupId) : step4Target(params, hashes, groupId)), hourlyMicros: 200_000 }
      // Step 4 retains its enrollment-only placeholder.
      const fixtureHash = '0'.repeat(64)
      syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
        fixtures: [step5 ? fixture : { owner: 'pilot_' + fixtureHash, referenceSha256: fixtureHash, promptDigest: fixtureHash }] })
      binding = { organization: target.organization, project: target.project, groupId, leaseId: params.leaseId,
        generationId: params.generationId, deadline }
    } catch (error) { throw setupFailure('SUPERVISOR_CONFIG', error) }
    try { tls = pilotTls(params.tlsDir, params.caPem) } catch (error) { throw setupFailure('CONTROL_HOST', error) }
    const armIsCurrent = async armedBinding => {
      if (!live || existsSync(emergency) || (step5 && Date.now() >= deadline)) return false
      if (step5 && (armedBinding.deadline !== deadline ||
          readFileSync(join(root, 'guard-armed-deadline'), 'utf8') !== String(deadline))) return false
      const age = Date.now() - statSync(guard).mtimeMs
      return age >= 0 && age < 30_000
    }
    let readInventory, readExecutionLogs
    try {
      readInventory = live ? createSaladEnrollmentInventory({ group: params.group, groupId, key: invocation.key })
        : async () => { throw Error('standalone control host') }
      if (step5) {
        const request = saladApi({ group: params.group, key: invocation.key })
        readExecutionLogs = options => readLogItems(request, options)
      }
    } catch (error) { throw setupFailure('SALAD_CONFIG', error) }
    const shutdown = new AbortController()
    const cancel = () => shutdown.abort()
    process.on('SIGINT', cancel)
    process.on('SIGTERM', cancel)
    let controlHost, monitor, failed = false
    try {
      try {
        controlHost = await startControlHost({ root, pgBin, tls, target, binding, startupDeadline, profile,
          syntheticPolicy, readInventory, readExecutionLogs, armIsCurrent, watchdogPublicKey, desktopSession,
          signCertificate: certificateSigner({ root, openssl, tls }) })
      } catch (error) { throw setupFailure(shutdown.signal.aborted ? 'INTERRUPTED' : 'CONTROL_HOST', error) }
      if (shutdown.signal.aborted) throw setupFailure('INTERRUPTED', Error('interrupted'))
      if (live && existsSync(emergency)) throw setupFailure('EMERGENCY', Error('emergency'))
      if (step5 && Date.now() >= setupDeadline) throw setupFailure('RUN_BINDING', Error('setup deadline'))
      console.log(`PASS ${label}_CONTROL_HOST_READY`)
      if (live) monitor = setInterval(() => {
        if (existsSync(emergency) || (step6 && controlHost.pendingShouldInterrupt())) process.emit('SIGTERM')
      }, 1000)
      // Hand heartbeat ownership to the supervisor (it beats right after its remote preflight; the
      // guard's 90 s staleness covers that gap). From here a dead or hung supervisor goes stale.
      if (live) stopBeat()
      let retiredAt
      if (live) {
        const result = await execute({ syntheticOnly: true, syntheticPolicy, target,
        generationId: binding.generationId, startupDeadline, deadline,
        ...(step5 && { setupDeadline, workerCeiling: params.startupDeadline, inventoryDrifted: controlHost.inventoryDrifted,
          verifiedResult: controlHost.verifiedResult, lastDenialReason: controlHost.lastDenialReason }),
        ...(step6 && { observeSupervisor: controlHost.observeSupervisor,
          confirmPending: controlHost.pendingConfirmed, shouldStop: controlHost.shouldStop,
          onRetired: at => { retiredAt = at } }),
        controller: controlHost.controller, authority: controlHost.authority, prepareGeneration: controlHost.prepareGeneration,
        approvalTimeoutMs: 120_000 })
        if (step6 && result === 0 && retiredAt !== undefined && !shutdown.signal.aborted && !controlHost.shouldStop()) {
          onVerifiedRetirement?.()
          if (monitor) { clearInterval(monitor); monitor = undefined }
          const remaining = await controlHost.openRetrieval(retiredAt)
          while (!shutdown.signal.aborted && remaining() > 0) {
            await delay(Math.max(1, Math.ceil(remaining())), undefined, { signal: shutdown.signal }).catch(error => {
              if (error.name !== 'AbortError') throw error
            })
          }
        }
        return result
      }
      await once(shutdown.signal, 'abort')
      return 0
    } catch (error) {
      failed = true
      throw error
    } finally {
      if (monitor) clearInterval(monitor)
      // A cleanup failure must not mask the setup reason of the original failure.
      try { await controlHost?.stop() }
      catch (error) { if (!failed) throw setupFailure('CONTROL_HOST', error) }
      finally {
        process.removeListener('SIGINT', cancel)
        process.removeListener('SIGTERM', cancel)
      }
    }
  }
  if (action === 'control-host') return await compose()
  if (action !== 'run') throw Error('action')
  if (step5) {
    const profileFlag = rest.indexOf('--profile')
    if (profileFlag < 0 || rest[profileFlag + 1] !== 'step5') throw Error('profile')
  }
  return await supervisorCli(rest, { compose })
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code }).catch(() => {
    console.error('FAIL SALAD_STEP4_CONTROL_HOST')
    process.exitCode = 1
  })
}

module.exports = { startControlHost, certificateSigner, pilotTls, startSetupHeartbeat, runCli }
