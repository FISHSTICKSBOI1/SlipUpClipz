'use strict'

const { requirePython } = require('../../tools/python-preflight.cjs')

const assert = require('node:assert/strict')
const {test} = require('node:test')
const {once} = require('node:events')
const {execFileSync, spawn} = require('node:child_process')
const {createConnection, createServer} = require('node:net')
const {request} = require('node:https')
const {createInterface} = require('node:readline')
const {randomUUID, X509Certificate} = require('node:crypto')
const {mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {join, resolve} = require('node:path')
const {pilot, path, denied} = require('./enrollment-route.test.cjs')
const {createPilotEnrollmentKey} = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const {createWorkerTlsServer, createWorkerEnrollmentListener} =
  require('../../netlify/lib/cloud-ai/provider/worker-tls.cjs')
const {createPilotLogAttestationController, createPilotLogAttestationReader} =
  require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-attestations.cjs')
const {createPilotPermitConsumer} = require('../../netlify/lib/cloud-ai/pg/pilot-enrollment-permits.cjs')
const {createWorkerGenerations} = require('../../netlify/lib/cloud-ai/pg/worker-generations.cjs')

const bin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL
const suffix = process.platform === 'win32' ? '.exe' : ''
const host = '127.0.0.1'
const close = server => new Promise((ok, fail) => server.close(error => error ? fail(error) : ok()))
const listen = (server, ...address) => new Promise((ok, fail) => {
  const listener = server.listen(0, ...address, () => ok(listener))
  listener.once('error', fail)
})

async function postgres(t, root) {
  const data = join(root, 'data')
  const net = createServer().listen(0, host)
  await once(net, 'listening')
  const port = net.address().port
  await close(net)
  const user = 'cloud_test_bootstrap'
  const command = tool => join(resolve(bin), tool + suffix)
  const run = (tool, args) => execFileSync(command(tool), args,
    {timeout:25_000, stdio:'ignore', windowsHide:true})
  run('initdb', ['-A','trust','-U',user,'-D',data,'--locale=C','--encoding=UTF8'])
  if (process.platform === 'win32') {
    // Restricted Windows tokens can start postgres directly.
    const child = spawn(command('postgres'), ['-D',data,'-h',host,'-p',String(port)],
      {windowsHide:true, stdio:['ignore','ignore','pipe']})
    const exit = once(child, 'close')
    t.after(async () => {
      try { run('pg_ctl', ['-D',data,'-m','fast','-w','stop']) }
      finally { child.kill(); await exit }
    })
    await new Promise((ok, fail) => {
      const timer = setTimeout(() => fail(Error('PostgreSQL startup timed out')), 10_000)
      exit.then(([code]) => { clearTimeout(timer); fail(Error('PostgreSQL exited: ' + code)) }, fail)
      child.stderr.setEncoding('utf8')
      let recent = ''
      child.stderr.on('data', chunk => {
        recent = (recent + chunk).slice(-4096)
        if (recent.includes('database system is ready to accept connections')) {
          clearTimeout(timer)
          ok()
        }
      })
    })
  } else {
    run('pg_ctl', ['-D',data,'-l',join(root,'postgres.log'),'-o',`-h ${host} -p ${port}`,'-w','start'])
    t.after(() => run('pg_ctl', ['-D',data,'-m','fast','-w','stop']))
  }
  const {Client, Pool} = require('./pg-driver.cjs')
  const {pilotMigrationFiles} = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')
  const connection = {host, port, database:'postgres', ssl:false, connectionTimeoutMillis:5000}
  const setup = new Client({...connection, user})
  const controller = new Pool({...connection, user:'cloud_ai_gpu_controller', max:2})
  const enroller = new Pool({...connection, user:'cloud_ai_enroller', max:2})
  t.after(() => Promise.all([setup.end(), controller.end(), enroller.end()]))
  await setup.connect()
  assert.equal(realpathSync((await setup.query('SHOW data_directory')).rows[0].data_directory), realpathSync(data))
  await setup.query(`CREATE ROLE cloud_ai_migrator NOLOGIN; CREATE ROLE cloud_ai_app LOGIN;
    CREATE ROLE cloud_ai_gpu_controller LOGIN NOINHERIT; CREATE ROLE cloud_ai_enroller LOGIN NOINHERIT;
    CREATE ROLE cloud_ai_broker LOGIN NOINHERIT;
    CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator; GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app;
    BEGIN; SET LOCAL ROLE cloud_ai_migrator;
    CREATE TABLE cloud_ai.pilot_migration_history (version text PRIMARY KEY, sha256 text NOT NULL)`)
  for (const {version, sql, checksum} of pilotMigrationFiles()) {
    await setup.query(sql)
    await setup.query('INSERT INTO cloud_ai.pilot_migration_history VALUES ($1,$2)', [version, checksum])
  }
  await setup.query('COMMIT')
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
  return {setup, controller:transaction(controller), enroller:transaction(enroller)}
}

function certificates(root) {
  const run = args => execFileSync(openssl, args, {cwd:root, timeout:5000, stdio:'ignore', windowsHide:true})
  const read = name => readFileSync(join(root, name), 'ascii')
  run(['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-days','1',
    '-subj','/CN=Disposable Pilot CA','-addext','basicConstraints=critical,CA:TRUE',
    '-keyout','ca.key','-out','ca.pem'])
  run(['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=localhost',
    '-keyout','server.key','-out','server.csr'])
  writeFileSync(join(root,'server.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  writeFileSync(join(root,'worker.ext'), 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n')
  const ca = ['-CA','ca.pem','-CAkey','ca.key']
  run(['x509','-req','-in','server.csr',...ca,'-set_serial','1','-days','1','-extfile','server.ext','-out','server.pem'])
  const tls = {ca:read('ca.pem'), key:read('server.key'), cert:read('server.pem')}
  return {tls, sign({publicKey, expiresAt}) {
    writeFileSync(join(root,'worker.pub'), publicKey.export({type:'spki', format:'pem'}))
    const end = new Date(expiresAt).toISOString().slice(0, 19).replace(/[-:T]/g,'') + 'Z'
    run(['x509','-new','-force_pubkey','worker.pub','-subj','/CN=synthetic-test',...ca,
      '-set_serial','2','-not_after',end,'-extfile','worker.ext','-out','worker.pem'])
    return {certificate:read('worker.pem'), caChain:tls.ca}
  }}
}

function post(port, ca, pathname, body = '') {
  return new Promise((ok, fail) => {
    const req = request({host, port, ca, path:pathname, method:'POST', agent:false,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}}, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        ok([res.statusCode, JSON.parse(Buffer.concat(chunks))])
      } catch (error) { fail(error) }
    })
    req.setTimeout(5000, () => req.destroy(Error('loopback request timed out')))
    req.once('error', fail).end(body)
  })
}

const python = String.raw`
import base64, http.client, json, os, tempfile, time
from pathlib import Path
import salad_enrollment_client as client
import salad_enrollment_key as keys

# Publicly known disposable scalar. The factory never exports the worker key.
keys._new_scalar = lambda: 1
fixture_der = bytes.fromhex('30310201010420' + '00' * 31 + '01a00a06082a8648ce3d030107')
def factory(context, chain):
    with tempfile.TemporaryDirectory() as temp:
        key, cert = Path(temp, 'fixture.key'), Path(temp, 'chain.pem')
        key.write_bytes(b'-----BEGIN EC PRIVATE KEY-----\n' + base64.encodebytes(fixture_der)
                        + b'-----END EC PRIVATE KEY-----\n')
        cert.write_text(chain, encoding='ascii')
        context.load_cert_chain(cert, key)
    return context

# The issuer and disposable database use the host clock. Skew only worker wall-clock reads.
wall_time = time.time
client.time.time = lambda: wall_time() - 5
try:
    context = client.enroll(os.environ['SLIPUP_PILOT_ENROLLMENT_ORIGIN'], os.environ['SLIPUP_PILOT_CA_PEM'],
                            int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS']), context_factory=factory)
except client.EnrollmentError as error:
    print(json.dumps({'code':str(error), 'check':error.check, 'skew_bucket_s':error.skew_bucket_s}), flush=True)
    raise SystemExit(4) from None
worker = http.client.HTTPSConnection('127.0.0.1', int(os.environ['TEST_WORKER_PORT']), context=context, timeout=5)
try:
    worker.request('POST', '/internal/cloud-ai/pilot/assignment', body=b'')
    with worker.getresponse() as response:
        assert response.status == 200
        assert response.read(4096) == b'{"accepted":true}'
finally:
    worker.close()
`

const testEnrollment = (profile, lifetime, acceptedCount) => test(
  profile + ' retries a dropped challenge and exercises a binding credential ceiling with clock skew',
  {skip:bin === undefined || openssl === undefined, timeout:60_000}, async t => {
    const interpreter = requirePython()
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'slipup-enrollment-e2e-'))
    // Register deletion last in the cleanup sequence even if setup fails.
    const cleanup = []
    t.after(async () => {
      const errors = []
      for (const action of cleanup) {
        try { await action() } catch (error) { errors.push(error) }
      }
      rmSync(root, {recursive:true, force:true, maxRetries:8, retryDelay:250})
      if (errors.length) throw new AggregateError(errors, 'Enrollment fixture cleanup failed')
    })
    const db = await postgres({after:action => cleanup.unshift(action)}, root)
    const {tls, sign} = certificates(root)
    const config = pilot(Date.now() + 900_000, profile === 'step4' ? tls.ca : undefined)
    const {binding} = config
    const workers = createWorkerGenerations({transaction:db.enroller, resolveSecret:async () => Buffer.alloc(32)})
    const control = createPilotLogAttestationController(db.controller)
    const reader = createPilotLogAttestationReader(db.enroller)
    await db.setup.query('UPDATE cloud_ai.shared_gpu SET state=$1', [{spent:{}, disabled:false,
      lease:{id:binding.leaseId, phase:'initializing', deadline:binding.deadline, startupDeadline:binding.deadline - 1000},
      saladPilot:{consumed:true, binding}}])
    assert.equal(await control.reserve(binding, binding.deadline - 1000), true)
    const workerId = randomUUID()
    await workers.register({generationId:binding.generationId, workerId, podId:binding.instanceId, bootId:randomUUID()})
    let issued, ceiling, accepted = 0
    const enrollment = createWorkerEnrollmentListener({...config, tls, reader, workers, secretRef:'test',
      consume:createPilotPermitConsumer(db.enroller),
      signCertificate(grant) {
        assert.ok(grant.expiresAt < binding.deadline)
        assert.ok(grant.expiresAt - lifetime <= Date.now())
        assert.ok(grant.expiresAt - lifetime >= Date.now() - 2000)
        ceiling = grant.expiresAt
        issued = sign(grant)
        return issued
      }})
    const enrollmentServer = await listen(enrollment)
    const bootstrapPort = enrollmentServer.address().port
    cleanup.unshift(() => close(enrollment))
    const {server:worker} = createWorkerTlsServer({tls, lookup:workers.lookup,
      clientKey:Buffer.alloc(32), repository:{apply() { assert.fail('unexpected controller frame') }},
      verifyTermination:async () => false, pilot:{async handleWorker({worker, operation}) {
        assert.equal(operation, 'assignment')
        assert.equal(worker.id, workerId)
        assert.equal(worker.hostGeneration, binding.generationId)
        accepted++
        return {accepted:true}
      }}})
    worker.listen(0, host)
    await once(worker, 'listening')
    cleanup.unshift(() => close(worker))
    const workerPort = worker.address().port
    const publicKey = createPilotEnrollmentKey().publicKey
    const challenge = () => post(bootstrapPort, tls.ca, path + 'challenge', JSON.stringify({publicKey}))
    assert.deepEqual(await challenge(), denied)
    for (const pathname of ['/internal/cloud-ai/worker', '/internal/cloud-ai/pilot/assignment']) {
      assert.deepEqual(await post(bootstrapPort, tls.ca, pathname), [404, {code:'enrollment_not_found'}])
      await assert.rejects(post(workerPort, tls.ca, pathname))
    }
    let connections = 0, resets = 0, pending = 0
    const proxy = createServer(socket => {
      // The dedicated worker proxy sees one connection per POST. Drop its second
      // challenge before TLS can reach the real listener.
      if (++connections === 2) {
        resets++
        socket.resetAndDestroy()
        return
      }
      const upstream = createConnection({host, port:bootstrapPort})
      socket.on('error', () => upstream.destroy())
      upstream.on('error', () => socket.destroy())
      socket.pipe(upstream).pipe(socket)
    })
    await listen(proxy, host)
    const proxyPort = proxy.address().port
    cleanup.unshift(() => close(proxy))

    let approveAfterPending
    const polledAfterReset = new Promise(resolve => { approveAfterPending = resolve })
    enrollmentServer.on('request', (req, res) => {
      if (req.url === path + 'challenge') {
        res.once('finish', () => {
          if (res.statusCode === 403 && ++pending === 2) approveAfterPending()
        })
      }
    })
    const child = spawn(interpreter, ['-B','-c',python], {
      cwd:resolve(__dirname, '../../tools/gpu-smoke'), windowsHide:true, timeout:25_000,
      env:{...process.env, SLIPUP_PILOT_LEASE:binding.leaseId, SLIPUP_PILOT_CA_PEM:tls.ca,
        SLIPUP_PILOT_STARTUP_DEADLINE_MS:String(Date.now() + 20_000), TEST_WORKER_PORT:String(workerPort),
        SLIPUP_PILOT_ENROLLMENT_ORIGIN:`https://${host}:${proxyPort}`},
    })
    const lines = createInterface({input:child.stdout})
    const output = []
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4096) })
    lines.on('line', line => output.push(line))
    const closed = once(child, 'close')
    const approved = (async () => {
      // If the worker dies before another pending poll, report its failure
      // instead of waiting for approval that can never complete.
      await Promise.race([
        polledAfterReset,
        closed.then(([exit]) => assert.fail(`Worker exited before retrying (${exit}): ${errors}`)),
      ])
      const fingerprint = JSON.parse(output[0])
      assert.equal(fingerprint.lease, binding.leaseId)
      assert.equal(fingerprint.v, 1)
      const keySha256 = fingerprint.slipup_enrollment_key
      assert.match(keySha256, /^[a-f0-9]{64}$/)
      assert.equal(await control.approve({binding, keySha256}), true)
      return keySha256
    })
    const [[exit], keySha256] = await Promise.all([closed, approved().catch(error => {
      child.kill()
      throw error
    })])
    assert.equal(exit, acceptedCount ? 0 : 4, errors)
    assert.equal(resets, 1)
    assert.equal(pending, 2)
    assert.equal(output.length, acceptedCount ? 2 : 3)
    if (!acceptedCount) {
      const failure = JSON.parse(output[2])
      assert.equal(failure.code, 'enrollment_response_invalid')
      assert.equal(failure.check, 'expiry_upper')
      assert.ok(Number.isInteger(failure.skew_bucket_s) && failure.skew_bucket_s >= 1 && failure.skew_bucket_s <= 5)
    }
    const retry = JSON.parse(output[1])
    assert.deepEqual(retry, {rehearsal:'challenge_retry', phase:'tls', outcome:'reset', consecutive:1})
    assert.equal(accepted, acceptedCount)
    const certificate = new X509Certificate(issued.certificate)
    assert.equal(Date.parse(certificate.validTo), Math.floor(ceiling / 1000) * 1000)
    assert.equal(await reader.releaseChallenge({binding, keySha256}), null)
    const receipt = await control.close(binding, true)
    assert.ok(receipt)
    assert.equal(await workers.lookup(certificate.fingerprint256.replaceAll(':', '').toLowerCase()), null)
  })

testEnrollment('step3', 600_000, 0)
testEnrollment('step4', 540_000, 1)
