'use strict'

const { pilotSetting } = require('../pilot-config.cjs')
const { createHash, createPublicKey, generateKeyPairSync, sign, verify } = require('node:crypto')
const { error } = require('./protocol.cjs')
const { mode, assertSyntheticMode, singleRunning, matchesLogPilot, step4Image, runningAnchorMode } = require('./log-attestation.cjs')

const audience = 'urn:slipupclipz:cloud-ai:pilot-enrollment'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const challengeLifetime = 60_000
const maxCredentialLifetime = 10 * 60_000
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const denied = () => error('pilot_enrollment_denied')

function enrollmentProof({ binding, nonce, evidence, publicKey }) {
  return Buffer.from(JSON.stringify([audience, binding.organization, binding.project, binding.groupId,
    binding.instanceId, binding.leaseId, binding.generationId, binding.deadline, nonce, digest(evidence), digest(publicKey)]))
}

function publicSigningKey(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(encoded)) throw denied()
  const bytes = Buffer.from(encoded, 'base64url')
  if (bytes.toString('base64url') !== encoded) throw denied()
  const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' })
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
      !key.export({ type: 'spki', format: 'der' }).equals(bytes)) throw denied()
  return { key, bytes }
}

function createPilotEnrollmentKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const bytes = publicKey.export({ type: 'spki', format: 'der' })
  const encoded = bytes.toString('base64url')
  return Object.freeze({ publicKey: encoded,
    prove({ binding, nonce, evidence }) {
      const proof = enrollmentProof({ binding, nonce, evidence, publicKey: bytes })
      const signature = sign('sha256', proof, { key: privateKey, dsaEncoding: 'ieee-p1363' })
      return { evidence, nonce, publicKey: encoded, signature: signature.toString('base64url') }
    },
    keyForTls: () => privateKey,
  })
}

// Offline protocol core. No default identity verifier, HTTP route, issuer or
// persistent store. A live caller must supply separately reviewed adapters.
function createPilotEnrollment({ binding, verifyIdentity, verifyInventory, consume, issue, now = Date.now,
  enrollmentMode = 'imds', logAttestation, fallback }) {
  if (fallback !== undefined) throw error('pilot_enrollment_configuration')
  if (enrollmentMode === mode) {
    if (verifyIdentity !== undefined || verifyInventory !== undefined) throw error('pilot_enrollment_configuration')
    const adapters = logAttestedAdapters(binding, logAttestation)
    verifyIdentity = adapters.verifyIdentity
    verifyInventory = adapters.verifyInventory
  } else if (enrollmentMode !== 'imds' || logAttestation !== undefined) {
    throw error('pilot_enrollment_configuration')
  }
  if (binding?.organization !== pilotSetting('saladOrganization') || binding.project !== pilotSetting('saladProject') ||
      ![binding.groupId, binding.instanceId, binding.leaseId, binding.generationId].every(id =>
        typeof id === 'string' && uuid.test(id)) || !Number.isSafeInteger(binding.deadline) ||
      ![verifyIdentity, verifyInventory, consume, issue].every(port => typeof port === 'function')) {
    throw error('pilot_enrollment_configuration')
  }
  // Leave room for an issuer clock ahead of the worker's 600 s validation bound.
  const step5 = enrollmentMode === mode && logAttestation.target.profile === 'step5' &&
    logAttestation.target.windowMode === runningAnchorMode
  const { attestationCutoff = 0, runDeadline = 0 } = step5 ? logAttestation : {}
  const enrollmentDeadline = step5 ? Math.min(binding.deadline, attestationCutoff, runDeadline) : binding.deadline
  const credentialLifetime = enrollmentMode === mode &&
    (step5 || logAttestation.target.profile === 'step4' || logAttestation.target.image === step4Image())
    ? maxCredentialLifetime - 60_000 : maxCredentialLifetime
  const target = Object.freeze({ organization: binding.organization, project: binding.project,
    groupId: binding.groupId, instanceId: binding.instanceId, leaseId: binding.leaseId,
    generationId: binding.generationId, deadline: binding.deadline })

  return async ({ evidence, nonce, publicKey, signature } = {}, signal) => {
    try {
      const at = now()
      if (signal?.aborted || !Number.isSafeInteger(at) || at >= enrollmentDeadline ||
          typeof evidence !== 'string' || !/^[A-Za-z0-9._-]{1,4096}$/.test(evidence) ||
          typeof nonce !== 'string' || !/^[a-f0-9]{64}$/.test(nonce) ||
          typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) throw denied()
      const { key, bytes } = publicSigningKey(publicKey)
      const raw = Buffer.from(signature, 'base64url')
      const proof = enrollmentProof({ binding: target, nonce, evidence, publicKey: bytes })
      if (raw.toString('base64url') !== signature || !verify('sha256', proof,
        { key, dsaEncoding: 'ieee-p1363' }, raw)) throw denied()

      // This normalized contract requires a trusted audience and key binding.
      // Merely parsing an IMDS JWT or adding the request key to claims is insufficient.
      const identity = enrollmentMode === mode
        ? await verifyIdentity(evidence, { signal, keySha256: digest(bytes) })
        : await verifyIdentity(evidence, { signal })
      const observedAt = now()
      if (!identity || identity.audience !== audience || identity.keySha256 !== digest(bytes) ||
          !['organization','project','groupId','instanceId'].every(field => identity[field] === target[field]) ||
          !Number.isSafeInteger(identity.issuedAt) || !Number.isSafeInteger(identity.expiresAt) ||
          !Number.isSafeInteger(observedAt) || identity.issuedAt > observedAt ||
          observedAt - identity.issuedAt > challengeLifetime || identity.expiresAt <= observedAt ||
          observedAt >= enrollmentDeadline || signal?.aborted) throw denied()

      const inventoryContext = enrollmentMode === mode ? { signal, identity } : { signal }
      if (await verifyInventory(target, inventoryContext) !== true || signal?.aborted) throw denied()
      const consumeAt = now()
      const latest = Math.min(identity.expiresAt, enrollmentDeadline, identity.issuedAt + challengeLifetime)
      if (!Number.isSafeInteger(consumeAt) || consumeAt < observedAt || consumeAt >= latest) throw denied()

      // The store must atomically check the server-issued nonce and its issue/expiry times,
      // the exact active generation/lease, and the digest's single-use constraint.
      // An ambiguous result burns the permit. There is no automatic retry or reissue.
      const claimed = await consume({ binding: target, nonceSha256: digest(nonce),
        evidenceSha256: digest(evidence), keySha256: digest(bytes), at: consumeAt, validUntil: latest,
        maxChallengeAge: challengeLifetime }, { signal })
      const issueAt = now()
      if (claimed !== true || signal?.aborted || !Number.isSafeInteger(issueAt) || issueAt < consumeAt || issueAt >= latest ||
          issueAt - identity.issuedAt > challengeLifetime) throw denied()
      const expiresAt = Math.min(issueAt + credentialLifetime, step5 ? runDeadline : target.deadline)
      // The issuer must persist/fence the generation and scope certificate, frame key,
      // and Access service identity to this grant before delivery to the enrolled key.
      const result = await issue(Object.freeze({ binding: target, publicKey: key,
        expiresAt }), { signal })
      const replyAt = now()
      if (signal?.aborted || !result || !Number.isSafeInteger(replyAt) || replyAt < issueAt || replyAt >= latest ||
          !Number.isSafeInteger(result.expiresAt) || result.expiresAt > expiresAt || result.expiresAt <= replyAt) throw denied()
      return result
    } catch {
      throw denied()
    }
  }
}

function logAttestedAdapters(binding, options) {
  const { syntheticPolicy, syntheticOnly, target, readAttestation, readInventory } = options ?? {}
  try {
    assertSyntheticMode({ enrollmentMode: mode, syntheticPolicy, syntheticOnly, target })
    if (target.id !== binding?.groupId || ![readAttestation,readInventory].every(port => typeof port === 'function')) throw denied()
  } catch {
    throw error('pilot_enrollment_configuration')
  }
  const profile = structuredClone(target)
  const expected = Object.freeze({ ...binding })
  return {
    async verifyIdentity(evidence, { signal, keySha256 }) {
      if (!uuid.test(evidence)) throw denied()
      const record = await readAttestation({ binding: expected, keySha256 }, { signal })
      const trusted = record?.binding
      if (!trusted || evidence !== record.attestationId ||
          !['organization','project','groupId','instanceId','leaseId','generationId','deadline']
        .every(field => trusted[field] === expected[field])) throw denied()
      return { ...trusted, audience, keySha256: record.keySha256, issuedAt: record.issuedAt, expiresAt: record.expiresAt }
    },
    async verifyInventory(targetBinding, { signal, identity }) {
      const snapshot = await readInventory({ signal })
      const running = singleRunning(snapshot)
      return matchesLogPilot(snapshot.record, profile, targetBinding.leaseId) &&
        running?.instanceId === identity.instanceId && running.machineId === identity.machineId
    },
  }
}

module.exports = { audience, createPilotEnrollment, createPilotEnrollmentKey }
