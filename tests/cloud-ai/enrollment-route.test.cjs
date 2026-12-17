'use strict'

const assert = require('node:assert/strict')
const {createHash, randomUUID} = require('node:crypto')
const {createServer, request} = require('node:http')
const {once} = require('node:events')
const {test} = require('node:test')
const {createPilotEnrollmentKey} = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')
const {createPilotEnrollmentRoute} = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment-route.cjs')
const {createSyntheticPilotPolicy} = require('../../netlify/lib/cloud-ai/synthetic-pilot-policy.cjs')
const {tokenHash} = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const {approvedGroup, step4Target} = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')

const path = '/internal/cloud-ai/pilot/enrollment/'
const hash = value => createHash('sha256').update(value).digest('hex')
const denied = [403, {code:'pilot_enrollment_denied'}]

function pilot(deadline = Date.now() + 120_000, caPem) {
  const binding = {organization:'pilot-org', project:'pilot-project', groupId:randomUUID(), leaseId:randomUUID(),
    instanceId:randomUUID(), generationId:randomUUID(), machineId:'machine-one', deadline}
  const group = 'slipupclipz-cloud-desktop-synthetic-test'
  const tokens = {TUNNEL_SERVICE_TOKEN_ID:'test-tunnel-token-ID', TUNNEL_SERVICE_TOKEN_SECRET:'test-tunnel-token-secret'}
  const hashes = Object.fromEntries(Object.entries(tokens).map(([name, value]) => [name, tokenHash(value)]))
  const profile = caPem ? step4Target({group, leaseId:binding.leaseId, caPem, startupDeadline:deadline - 1000,
    enrollHost:'pilot-enroll.slipupclipz.com', workerHost:'pilot-worker.slipupclipz.com'}, hashes, binding.groupId)
    : {...approvedGroup('step3'), id:binding.groupId, organization:binding.organization, project:binding.project, group}
  const target = {...profile, hourlyMicros:100_000}
  const digest = 'a'.repeat(64)
  const syntheticPolicy = createSyntheticPilotPolicy({deployment:'isolated-synthetic-pilot', target,
    fixtures:[{owner:'pilot_' + digest, referenceSha256:digest, promptDigest:digest}]})
  const record = {name:group, id:binding.groupId, organization_name:binding.organization, project_name:binding.project,
    replicas:1, priority:'high', pending_change:false, autostart_policy:false, restart_policy:'never',
    create_time:new Date().toISOString(), startup_probe:target.startup_probe, readiness_probe:target.readiness_probe,
    liveness_probe:target.liveness_probe, container:{image:target.image, command:target.command, image_caching:true,
      environment_variables:caPem ? {...target.environment, ...tokens} : {SLIPUP_PILOT_LEASE:binding.leaseId},
      resources:{cpu:4, memory:16384, storage_amount:53687091200, gpu_classes:[target.gpuClass]}},
    current_state:{status:'running', instance_status_counts:{allocating_count:0, creating_count:0,
      running_count:1, stopping_count:0}}}
  return {binding, target, syntheticPolicy, syntheticOnly:true,
    readInventory:async () => ({record, instances:[{id:binding.instanceId, machine_id:binding.machineId, state:'running'}]})}
}

async function fixture(t, runDuration = 120_000, recordCompletion) {
  const epoch = Date.now()
  const config = pilot(epoch + runDuration)
  const key = createPilotEnrollmentKey()
  const nonce = 'b'.repeat(64)
  const attestationId = randomUUID()
  const keySha256 = hash(Buffer.from(key.publicKey, 'base64url'))
  const state = {approved:false, revoked:false, consumed:false, signed:[], offset:0}
  const active = input => state.approved && !state.revoked && !state.consumed && input.keySha256 === keySha256
  const route = createPilotEnrollmentRoute({...config, secretRef:'fixture', now:() => epoch + state.offset, recordCompletion,
    reader:{
      async releaseChallenge(input) { return active(input) ? {nonce, evidence:attestationId} : null },
      async readAttestation(input, options) {
        await state.onRead?.(options.signal)
        if (active(input)) return {attestationId, binding:config.binding, keySha256,
          issuedAt:epoch - 100, expiresAt:epoch + 30_000}
      },
    },
    async consume(input) {
      if (!active(input) || input.nonceSha256 !== hash(nonce) || input.evidenceSha256 !== hash(attestationId)) return false
      state.consumed = true
      return true
    },
    async signCertificate(grant) {
      state.signed.push(grant)
      throw Error('private issuer diagnostic')
    },
    workers:{async enroll() { assert.fail('invalid issuance must never reach the registry') }},
  })
  const server = createServer(route)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = (operation, input) => new Promise((resolve, reject) => {
    const req = request({host:'127.0.0.1', port:server.address().port, path:path + operation, method:'POST',
      headers:{'content-type':'application/json'}}, async res => {
      try {
        const chunks = []
        for await (const chunk of res) chunks.push(chunk)
        resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))])
      } catch (error) { reject(error) }
    }).on('error', reject)
    // Writing explicitly exercises the chunked-body cap.
    req.write(typeof input === 'string' ? input : JSON.stringify(input))
    req.end()
  })
  return {config, key, nonce, attestationId, state, post, epoch, port:server.address().port}
}

if (require.main === module) {
  test('completion records a premature close once with only fixed diagnostics', {timeout:5000}, async t => {
    const records = []
    const emitter = new (require('node:events').EventEmitter)()
    const {config, key, nonce, attestationId, state, port} = await fixture(t, 120_000, record => {
      records.push(record)
      emitter.emit('record')
    })
    state.approved = true
    state.onRead = signal => {
      const aborted = once(signal, 'abort')
      emitter.emit('read')
      return aborted
    }
    const reading = once(emitter, 'read')
    const recording = once(emitter, 'record')
    const req = request({host:'127.0.0.1', port, path:path + 'complete', method:'POST',
      headers:{'content-type':'application/json'}})
    req.on('error', () => {})
    req.end(JSON.stringify(key.prove({binding:config.binding, nonce, evidence:attestationId})))
    await reading
    req.destroy()
    await recording
    assert.equal(records.length, 1)
    const [record] = records
    assert.equal(record.response, 'premature_close')
    assert.equal(record.outcome, 'no_response')
    assert.deepEqual(record.steps.map(({name, outcome}) => [name, outcome]), [['db_read', 'interrupted']])
    assert.equal(state.consumed, false)
  })

  test('challenge only releases an approved exact key and uses uniform denial', async t => {
    const {key, state, post, nonce, attestationId} = await fixture(t)
    const publicKey = key.publicKey
    assert.deepEqual(await post('challenge', {publicKey}), denied)
    assert.deepEqual(await post('challenge', {publicKey:'invalid'}), denied)
    state.approved = true
    assert.deepEqual(await post('challenge', {publicKey:createPilotEnrollmentKey().publicKey}), denied)
    const [status, grant] = await post('challenge', {publicKey})
    assert.equal(status, 200)
    assert.equal(grant.nonce, nonce)
    assert.equal(grant.attestationId, attestationId)
    assert.equal(Object.hasOwn(grant.binding, 'machineId'), false)
    assert.deepEqual(await post('challenge?', {publicKey}), [404, {code:'enrollment_not_found'}])
  })

  test('completion denies wrong keys, signatures, nonces, evidence and revoked generations', async t => {
    const {config, key, nonce, attestationId, state, post} = await fixture(t)
    state.approved = true
    const proof = {binding:config.binding, nonce, evidence:attestationId}
    const valid = key.prove(proof)
    for (const attempt of [createPilotEnrollmentKey().prove(proof),
      {...valid, signature:'A'.repeat(86)}, key.prove({...proof, nonce:'c'.repeat(64)}),
      key.prove({...proof, evidence:randomUUID()})]) {
      assert.deepEqual(await post('complete', attempt), denied)
    }
    state.revoked = true
    assert.deepEqual(await post('complete', valid), denied)
    assert.deepEqual(await post('challenge', {publicKey:key.publicKey}), denied)
    assert.equal(state.consumed, false)
    state.revoked = false
    assert.deepEqual(await post('complete', valid), denied)
    assert.equal(state.signed.length, 1)
    assert.equal(state.signed[0].expiresAt, config.binding.deadline)
    state.offset += 10_000
    assert.deepEqual(await post('complete', valid), denied)
    assert.equal(state.signed.length, 1)
  })

  test('caps chunked bodies and limits each public key independently', async t => {
    const {key, post} = await fixture(t)
    assert.deepEqual(await post('challenge', 'x'.repeat(8193)), [413, {code:'enrollment_body_limit'}])
    for (let n = 0; n < 6; n++) assert.deepEqual(await post('challenge', {publicKey:key.publicKey}), denied)
    assert.deepEqual(await post('challenge', {publicKey:key.publicKey}), [429, {code:'enrollment_rate_limit'}])
    assert.deepEqual(await post('challenge', {publicKey:createPilotEnrollmentKey().publicKey}), denied)
  })

  test('limits the signer grant to ten minutes during longer runs', async t => {
    const {config, key, nonce, attestationId, state, post, epoch} = await fixture(t, 900_000)
    state.approved = true
    assert.deepEqual(await post('complete', key.prove({binding:config.binding, nonce,
      evidence:attestationId})), denied)
    assert.equal(state.signed.length, 1)
    assert.equal(state.signed[0].expiresAt, epoch + 600_000)
  })
}

module.exports = {pilot, path, hash, denied}
