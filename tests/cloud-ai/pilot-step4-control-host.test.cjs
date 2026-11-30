'use strict'

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { randomUUID, generateKeyPairSync, X509Certificate } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { request } = require('node:https')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { test } = require('node:test')
const { startControlHost, certificateSigner, pilotTls } = require('../../tools/desktop-cloud-preview/pilot-step4-control-host.cjs')
const { step4Target } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { tokenHash } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { createPilotEnrollmentKey } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')

const pgBin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL
const host = '127.0.0.1'
const challenge = '/internal/cloud-ai/pilot/enrollment/challenge'
const workerPath = '/internal/cloud-ai/worker'
const denied = [403, { code: 'pilot_enrollment_denied' }]

function certificates(root) {
  const run = args => execFileSync(openssl, args, { cwd: root, stdio: 'ignore', windowsHide: true, timeout: 5000 })
  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=Disposable Step4 CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem'])
  run(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=pilot',
    '-keyout', 'server.key', '-out', 'server.csr'])
  writeFileSync(join(root, 'server.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n')
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1', '-days', '1',
    '-extfile', 'server.ext', '-out', 'server.pem'])
  return pilotTls(root, readFileSync(join(root, 'ca.pem'), 'utf8'))
}

function post(port, ca, path, body = '') {
  return new Promise((ok, fail) => {
    const req = request({ host, port, ca, path, method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, async res => {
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
import base64, http.client, os, tempfile
from pathlib import Path
import salad_enrollment_client as client
import salad_enrollment_key as keys

# Fixture key with public, deterministic scalar. Only this test loads it from disk.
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

context = client.enroll(os.environ['TEST_ENROLLMENT_ORIGIN'], os.environ['SLIPUP_PILOT_CA_PEM'],
                        int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS']), context_factory=factory)
worker = http.client.HTTPSConnection('127.0.0.1', int(os.environ['TEST_WORKER_PORT']), context=context, timeout=5)
try:
    worker.request('GET', '/tls-probe')
    with worker.getresponse() as response:
        assert response.status == 404
finally:
    worker.close()
`

test('Step 4 composes PostgreSQL 17 and both loopback listeners and enrolls the Python worker',
  { skip: !pgBin || !openssl, timeout: 60_000 }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'slipup-step4-'))
    let controlHost
    t.after(async () => {
      await controlHost?.stop()
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    })
    const tls = certificates(root)
    const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'fixture-token-id', TUNNEL_SERVICE_TOKEN_SECRET: 'fixture-token-secret' }
    const hashes = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenHash(value)]))
    const groupId = randomUUID()
    const startupDeadline = Date.now() + 40_000
    const deadline = startupDeadline + 30_000
    const group = 'slipupclipz-cloud-desktop-synthetic-step4-aabbcc'
    const leaseId = randomUUID()
    const params = { group, leaseId, caPem: tls.ca, startupDeadline,
      enrollHost: 'pilot-enroll.slipupclipz.com', workerHost: 'pilot-worker.slipupclipz.com' }
    const target = { ...step4Target(params, hashes, groupId), hourlyMicros: 100_000 }
    const digest = '0'.repeat(64)
    const syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target,
      fixtures: [{ owner: 'pilot_' + digest, referenceSha256: digest, promptDigest: digest }] })
    const { organization, project, image } = target
    const binding = { organization, project, groupId, leaseId, generationId: randomUUID(), deadline,
      instanceId: randomUUID(), machineId: 'fixture-machine' }
    const arm = { group, groupId, leaseId, image, deadline, hourlyMicros: target.hourlyMicros }
    const { publicKey: watchdogPublicKey } = generateKeyPairSync('ed25519')
    const portProbe = createServer().listen(0, host)
    await once(portProbe, 'listening')
    const pgPort = portProbe.address().port
    await new Promise(ok => portProbe.close(ok))
    const record = { name: group, id: groupId, organization_name: organization, project_name: project,
      replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
      startup_probe: target.startup_probe, readiness_probe: target.readiness_probe, liveness_probe: target.liveness_probe,
      container: { image, command: target.command, image_caching: true, environment_variables: { ...target.environment, ...tokens },
        resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [target.gpuClass] } },
      current_state: { status: 'running' } }
    const readInventory = async () => ({ record,
      instances: [{ id: binding.instanceId, machine_id: binding.machineId, state: 'running' }] })
    const signer = certificateSigner({ root, openssl, tls })
    let issued
    let armed = false
    controlHost = await startControlHost({ root, pgBin, pgPort, workerPort: 0, enrollmentPort: 0,
      tls, target, binding, startupDeadline, syntheticPolicy, readInventory, armIsCurrent: async () => armed,
      watchdogPublicKey, signCertificate(grant, options) { issued = signer(grant, options); return issued } })
    const { controller, authority, prepareGeneration, workers, enrollmentPort, workerPort } = controlHost
    const probeKey = createPilotEnrollmentKey().publicKey
    assert.deepEqual(await post(enrollmentPort, tls.ca, challenge, JSON.stringify({ publicKey: probeKey })), denied)
    await assert.rejects(post(workerPort, tls.ca, workerPath), { code: 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED' })
    assert.equal(await controller.reserve(binding, startupDeadline), true)
    assert.equal(await authority.claimOneShotStart(arm), false)
    armed = true
    assert.equal(await authority.claimOneShotStart(arm), true)
    assert.equal(await authority.claimOneShotStart(arm), false)
    await prepareGeneration(binding)
    assert.deepEqual(await post(enrollmentPort, tls.ca, challenge, JSON.stringify({ publicKey: probeKey })), denied)

    const interpreter = process.env.SLIPUP_TEST_PYTHON || (process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "python -c 'import sys; print(sys.executable)'"],
        { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim()
      : 'python')
    const child = spawn(interpreter, ['-B', '-c', python], {
      cwd: resolve(__dirname, '../../tools/gpu-smoke'), windowsHide: true, timeout: 20_000,
      env: { ...process.env, SLIPUP_PILOT_LEASE: leaseId, SLIPUP_PILOT_CA_PEM: tls.ca,
        SLIPUP_PILOT_STARTUP_DEADLINE_MS: String(startupDeadline), TEST_WORKER_PORT: String(workerPort),
        TEST_ENROLLMENT_ORIGIN: 'https://' + host + ':' + enrollmentPort },
    })
    const output = []
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4096) })
    const lines = createInterface({ input: child.stdout })
    let approval
    lines.on('line', line => {
      output.push(line)
      if (output.length !== 1) return
      approval = Promise.resolve().then(async () => {
        const { slipup_enrollment_key: keySha256, lease, v } = JSON.parse(line)
        assert.equal(lease, leaseId)
        assert.equal(v, 1)
        assert.match(keySha256, /^[a-f0-9]{64}$/)
        assert.equal(await controller.approve({ binding, keySha256 }), true)
      })
      approval.catch(() => child.kill())
    })
    const [exit] = await once(child, 'close')
    await approval
    assert.equal(exit, 0, errors)
    assert.equal(output.length, 1)
    assert.equal((await controller.enrollmentState(binding)).issued, true)
    const pin = new X509Certificate(issued.certificate).fingerprint256.replaceAll(':', '').toLowerCase()
    assert.equal((await workers.lookup(pin)).hostGeneration, binding.generationId)
    assert.ok(await controller.close(binding, false))
    assert.equal(await workers.lookup(pin), null)
  })
