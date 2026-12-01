'use strict'

const { requirePython } = require('../../tools/python-preflight.cjs')

const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { randomUUID, generateKeyPairSync, createHash } = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:net')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { test } = require('node:test')
const { startControlHost, certificateSigner, pilotTls } = require('../../tools/desktop-cloud-preview/pilot-step4-control-host.cjs')
const { createSaladEnrollmentInventory } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { saladApi, step5Target } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { tokenHash, readLogItems } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { createSyntheticPilotPolicy } = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const { fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')

const pgBin = process.env.SLIPUP_CLOUD_TEST_PG_BIN
const openssl = process.env.CLOUD_AI_TEST_OPENSSL
const host = '127.0.0.1'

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

const python = String.raw`
import base64, os, sys, tempfile
from pathlib import Path
import salad_enrollment_client as client
import salad_enrollment_key as keys

# Fixture key with public, deterministic scalar. Only this test loads it from disk.
if sys.platform != 'linux':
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
                        int(os.environ['SLIPUP_PILOT_STARTUP_DEADLINE_MS']), context_factory=None if sys.platform == 'linux' else factory)
from salad_enrollment_rehearsal import run_enrolled_job
import salad_step5_job as job

original_request = job.request
def capture_result(*args):
    global upload_request
    if args[2].startswith('result/'):
        upload_request = args
    return original_request(*args)

job.request = capture_result
code = run_enrolled_job(context, int(os.environ['TEST_WORKER_PORT']), rehearsal=True)
if code != 0:
    raise SystemExit(code)
try:
    original_request(*upload_request)
except ValueError as error:
    assert str(error) == 'status'
else:
    raise RuntimeError('duplicate-result-accepted')
`

test('Step 5 runs the Python job over real mTLS with disposable PostgreSQL and Salad logs without stream labels',
  { skip: !pgBin || !openssl, timeout: 75_000 }, async t => {
    const interpreter = requirePython()
    const root = mkdtempSync(join(tmpdir(), 'slipup-step5-'))
    let controlHost
    t.after(async () => {
      await controlHost?.stop()
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
    })
    Object.assign(process.env, { REHEARSAL_DIR: root, REHEARSAL_LOG: join(root, 'fake-salad.jsonl'),
      REHEARSAL_MODE: 'step5-job' })
    writeFileSync(join(root, 'step5-logs.json'), '[]')
    require('./live-rehearsal/salad-fake-preload.cjs')

    const tls = certificates(root)
    const tokens = { TUNNEL_SERVICE_TOKEN_ID: 'fixture-token-id', TUNNEL_SERVICE_TOKEN_SECRET: 'fixture-token-secret' }
    const hashes = Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, tokenHash(value)]))
    const group = 'slipupclipz-cloud-desktop-synthetic-step5-aabbcc'
    const groupId = randomUUID()
    const leaseId = randomUUID()
    const deadline = Date.now() + 120_000
    const params = { group, leaseId, caPem: tls.ca, startupDeadline: deadline,
      enrollHost: 'pilot-enroll.slipupclipz.com', workerHost: 'pilot-worker.slipupclipz.com' }
    const image = 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:' + '1'.repeat(64)
    const target = { ...step5Target(params, hashes, groupId, image), hourlyMicros: 100_000 }
    const syntheticPolicy = createSyntheticPilotPolicy({ deployment: 'isolated-synthetic-pilot', target, fixtures: [fixture] })
    const { organization, project } = target
    const binding = { organization, project, groupId, leaseId, generationId: randomUUID(), deadline,
      instanceId: randomUUID(), machineId: 'fixture-machine' }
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
      create_time: new Date(Date.now() - 60_000).toISOString(),
      current_state: { status: 'running', instance_status_counts: {
        running_count: 1, allocating_count: 0, creating_count: 0, stopping_count: 0,
      } } }
    writeFileSync(join(root, 'step5-inventory.json'), JSON.stringify({ record,
      instances: [{ id: binding.instanceId, machine_id: binding.machineId, state: 'running' }] }))
    const readInventory = createSaladEnrollmentInventory({ group, groupId, key: 'fixture-api-key' })
    const request = saladApi({ group, key: 'fixture-api-key' })
    controlHost = await startControlHost({ root, pgBin, pgPort, workerPort: 0, enrollmentPort: 0, tls, target,
      binding, startupDeadline: deadline, syntheticPolicy, readInventory, armIsCurrent: async () => true,
      readExecutionLogs: options => readLogItems(request, options), watchdogPublicKey,
      signCertificate: certificateSigner({ root, openssl, tls }) })
    const { controller, authority, prepareGeneration, verifiedResult, enrollmentPort, workerPort } = controlHost
    assert.equal(await controller.reserveRunningAnchor(binding), true)
    assert.equal(await authority.claimOneShotStart({ group, groupId, leaseId, image, deadline,
      hourlyMicros: target.hourlyMicros }), true)
    const at = Date.now()
    const { instanceId, machineId } = binding
    Object.assign(binding, await controller.latchRunningAnchor(binding, { start: at, at, monotonicAt: 1, instanceId, machineId }))
    assert.ok(binding.runDeadline)
    await prepareGeneration(binding)
    assert.equal(verifiedResult(binding), false)

    const child = spawn(interpreter, ['-B', '-c', python], {
      cwd: resolve(__dirname, '../../tools/gpu-smoke'), windowsHide: true, timeout: 25_000,
      env: { ...process.env, SLIPUP_STEP5_REHEARSAL_STUB: '1', SLIPUP_PILOT_LEASE: leaseId, SLIPUP_PILOT_CA_PEM: tls.ca,
        SLIPUP_PILOT_STARTUP_DEADLINE_MS: String(deadline), TEST_WORKER_PORT: String(workerPort),
        TEST_ENROLLMENT_ORIGIN: 'https://' + host + ':' + enrollmentPort },
    })
    const output = []
    let errors = ''
    let approval
    child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4096) })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const payload = JSON.parse(line)
      output.push(payload)
      if (output.length === 1) {
        approval = controller.approve({ binding, keySha256: payload.slipup_enrollment_key })
        approval.catch(() => child.kill())
      }
      if (payload.rehearsal === 'generated') {
        const time = new Date().toISOString()
        writeFileSync(join(root, 'step5-logs.json'), JSON.stringify([{ resource: { type: 'container', labels: {
          project_name: project, container_group_name: group, instance_id: instanceId, machine_id: machineId,
        } }, json_log: payload, time, receive_time: time }]))
      }
    })
    const [exit] = await once(child, 'close')
    assert.equal(await approval, true)
    assert.equal(exit, 0, errors + JSON.stringify(output.slice(1)))
    assert.deepEqual(output.slice(1).map(line => line.rehearsal), ['mtls_accepted', 'assigned', 'generated', 'uploaded'])
    assert.deepEqual(output[2], { rehearsal: 'assigned' })
    assert.deepEqual(output[3], { rehearsal: 'generated', duration_s: 0.5, gen_seconds: output[3].gen_seconds })
    assert.ok(Number.isFinite(output[3].gen_seconds))
    assert.deepEqual(output[4], { rehearsal: 'uploaded' })
    assert.equal(verifiedResult(binding), true)
    assert.equal(verifiedResult({ ...binding, machineId: 'wrong' }), false)
    const wav = readFileSync(join(root, 'step5-media', 'result.wav'))
    const receipt = JSON.parse(readFileSync(join(root, 'step5-media', 'receipt.json')))
    assert.equal(receipt.sha256, createHash('sha256').update(wav).digest('hex'))
    assert.equal(receipt.bytes, wav.length)
    assert.equal(receipt.durationMs, 500)
    assert.equal(receipt.leaseId, leaseId)
    assert.equal(receipt.generationId, binding.generationId)
    assert.ok(receipt.acceptedAt < binding.runDeadline)
    assert.ok(await controller.close(binding, false))
  })
