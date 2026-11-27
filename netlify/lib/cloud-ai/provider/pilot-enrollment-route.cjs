'use strict'

const { createHash, createPublicKey, X509Certificate } = require('node:crypto')
const { matchesLogPilot, singleRunning, runningAnchorMode } = require('./log-attestation.cjs')
const { createPilotEnrollment } = require('./pilot-enrollment.cjs')

const PATH = '/internal/cloud-ai/pilot/enrollment/'
const MAX_BODY = 8192
const MAX_REPLY = 32768
const WINDOW = 10_000
const MAX_KEYS = 1024
const MAX_REQUESTS = 6
const MODE = 'log-attested-synthetic'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const noncePattern = /^[a-f0-9]{64}$/

function keyDigest(encoded) {
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(encoded)) throw Error()
  const bytes = Buffer.from(encoded, 'base64url')
  const key = createPublicKey({key:bytes, type:'spki', format:'der'})
  if (bytes.toString('base64url') !== encoded || key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails.namedCurve !== 'prime256v1' ||
      !key.export({type:'spki', format:'der'}).equals(bytes)) throw Error()
  return createHash('sha256').update(bytes).digest('hex')
}

function createPilotEnrollmentRoute({binding, reader, readInventory, target, syntheticPolicy,
  syntheticOnly, consume, signCertificate, workers, secretRef, now = Date.now}) {
  if (![reader?.readAttestation, reader?.releaseChallenge, signCertificate, workers?.enroll]
    .every(port => typeof port === 'function') || typeof secretRef !== 'string' || !secretRef) {
    throw Error('pilot_enrollment_configuration')
  }
  const {organization, project, groupId, instanceId, leaseId, generationId, deadline} = binding
  const step5 = target?.profile === 'step5' && target.windowMode === runningAnchorMode
  const { attestationCutoff = 0, runDeadline = 0 } = step5 ? binding : {}
  const enrollmentDeadline = step5 ? Math.min(deadline, attestationCutoff, runDeadline) : deadline
  async function checkPair(signal) {
    const snapshot = await readInventory({signal})
    const running = singleRunning(snapshot)
    if (!matchesLogPilot(snapshot.record, target, leaseId) || running?.instanceId !== instanceId ||
        running.machineId !== binding.machineId || now() >= enrollmentDeadline) throw Error()
    signal.throwIfAborted()
  }
  const proofBinding = Object.freeze({organization, project, groupId, instanceId, leaseId, generationId, deadline})
  const complete = createPilotEnrollment({binding:proofBinding, consume, now, enrollmentMode:MODE,
    logAttestation:{syntheticPolicy, syntheticOnly, target, readInventory, attestationCutoff, runDeadline,
      readAttestation:(input, options) => reader.readAttestation(input, options)},
    async issue(grant, {signal}) {
      // The signer receives only the public key and its absolute validity ceiling.
      const {certificate, caChain} = await signCertificate(grant, {signal})
      if (typeof certificate !== 'string' || typeof caChain !== 'string' || !caChain) throw Error()
      const cert = new X509Certificate(certificate)
      const expiresAt = Date.parse(cert.validTo)
      if (cert.ca || !Number.isSafeInteger(expiresAt) || expiresAt <= now() ||
          expiresAt > grant.expiresAt || Date.parse(cert.validFrom) > now() ||
          !cert.publicKey.export({type:'spki', format:'der'})
            .equals(grant.publicKey.export({type:'spki', format:'der'}))) throw Error()
      const result = {certificate, caChain, expiresAt, workerGeneration:generationId}
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_REPLY) throw Error()
      signal.throwIfAborted()
      // The pilot registry calls migration 011's register_worker_certificate.
      if (step5) await checkPair(signal)
      await workers.enroll({generationId, certificate, secretRef, expiresAt}, {signal})
      return result
    },
  })
  const requests = new Map()
  let windowEnd = 0

  return async function handleEnrollment(req, res) {
    const reply = (status, payload) => {
      if (!res.destroyed) res.writeHead(status, {'content-type':'application/json',
        'cache-control':'no-store', connection:'close'}).end(JSON.stringify(payload))
    }
    const reject = (status, code) => reply(status, {code})
    const challenge = req.url === PATH + 'challenge'
    if (req.method !== 'POST' || (!challenge && req.url !== PATH + 'complete')) {
      req.resume()
      reject(404, 'enrollment_not_found')
      return
    }
    const abort = new AbortController()
    const cancel = () => abort.abort()
    res.once('close', cancel)
    const timer = setTimeout(() => { cancel(); req.socket.destroy() }, 5000)
    try {
      if (Number(req.headers['content-length']) > MAX_BODY) {
        reject(413, 'enrollment_body_limit')
        return
      }
      if (req.headers['content-type'] !== 'application/json') throw Error()
      let size = 0
      const chunks = []
      for await (const chunk of req.iterator({destroyOnReturn:false})) {
        size += chunk.length
        if (size > MAX_BODY) {
          reject(413, 'enrollment_body_limit')
          return
        }
        chunks.push(chunk)
      }
      const input = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
      const expected = challenge ? ['publicKey'] : ['publicKey', 'nonce', 'evidence', 'signature']
      if (!input || Object.keys(input).length !== expected.length ||
          !expected.every(field => Object.hasOwn(input, field))) throw Error()
      const keySha256 = keyDigest(input.publicKey)
      const at = now()
      if (at >= windowEnd) {
        requests.clear()
        windowEnd = at + WINDOW
      }
      const attempts = requests.get(keySha256) ?? 0
      if (attempts >= MAX_REQUESTS || (!attempts && requests.size >= MAX_KEYS)) {
        reject(429, 'enrollment_rate_limit')
        return
      }
      requests.set(keySha256, attempts + 1)
      if (at >= enrollmentDeadline || abort.signal.aborted) throw Error()
      if (challenge) {
        const permit = await reader.releaseChallenge({binding:proofBinding, keySha256}, {signal:abort.signal})
        if (!permit || !uuid.test(permit.evidence) || !noncePattern.test(permit.nonce) || now() >= enrollmentDeadline) throw Error()
        if (step5) await checkPair(abort.signal)
        if (!abort.signal.aborted) reply(200, {nonce:permit.nonce, attestationId:permit.evidence, binding:proofBinding})
      } else {
        reply(200, await complete(input, abort.signal))
      }
    } catch {
      reject(403, 'pilot_enrollment_denied')
    } finally {
      clearTimeout(timer)
    }
  }
}

module.exports = { createPilotEnrollmentRoute }
