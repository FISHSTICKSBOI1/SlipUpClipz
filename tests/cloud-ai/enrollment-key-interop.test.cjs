'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { resolve } = require('node:path')
const { test } = require('node:test')
const { audience, createPilotEnrollment } = require('../../netlify/lib/cloud-ai/provider/pilot-enrollment.cjs')

const pythonDirectory = resolve(__dirname, '../../tools/gpu-smoke')
const harness = `
import json
import sys

sys.path.insert(0, sys.argv[1])
from salad_enrollment_key import SaladEnrollmentKey

binding, nonce, evidence = json.loads(sys.argv[2])
key = SaladEnrollmentKey()
print(json.dumps({'publicKey': key.public_key, 'signature': key.prove(binding, nonce, evidence)}))
`

test('Python worker SPKI and P1363 proof pass the Node enrollment verifier', async t => {
  const at = 1_800_000_000_000
  const uuid = digit => `12345678-1234-4abc-8def-123456789ab${digit}`
  const binding = {
    organization: 'pilot-org', project: 'pilot-project', groupId: uuid(1), instanceId: uuid(2),
    leaseId: uuid(3), generationId: uuid(4), deadline: at + 30_000,
  }
  const nonce = 'a1'.repeat(32)
  const evidence = uuid(5)
  const executable = process.env.SLIPUP_TEST_PYTHON || 'python'
  const python = spawnSync(executable, ['-I', '-B', '-c', harness, pythonDirectory,
    JSON.stringify([binding, nonce, evidence])], { encoding: 'utf8', timeout: 10_000 })
  if (python.error?.code === 'ENOENT') {
    t.skip(`Python executable is unavailable: ${executable} (ENOENT)`)
    return
  }
  assert.ifError(python.error)
  assert.equal(python.status, 0, python.stderr)
  const { publicKey, signature } = JSON.parse(python.stdout)
  const spki = Buffer.from(publicKey, 'base64url')
  const keySha256 = createHash('sha256').update(spki).digest('hex')
  let identityChecks = 0

  // Run the production SPKI validation and ieee-p1363 verification with offline ports.
  const enroll = createPilotEnrollment({
    binding,
    now: () => at,
    async verifyIdentity(receivedEvidence) {
      identityChecks++
      assert.equal(receivedEvidence, evidence)
      return { ...binding, audience, keySha256, issuedAt: at, expiresAt: binding.deadline }
    },
    async verifyInventory() { return true },
    async consume() { return true },
    async issue({ publicKey: key, expiresAt }) {
      assert.deepEqual(key.export({ type: 'spki', format: 'der' }), spki)
      return { expiresAt }
    },
  })

  const request = { evidence, nonce, publicKey, signature }
  const tampered = Buffer.from(signature, 'base64url')
  assert.equal(tampered.length, 64)
  tampered[0] ^= 1
  await assert.rejects(enroll({ ...request, signature: tampered.toString('base64url') }),
    { code: 'pilot_enrollment_denied' })
  assert.equal(identityChecks, 0)
  assert.deepEqual(await enroll(request), { expiresAt: binding.deadline })
  assert.equal(identityChecks, 1)
})
