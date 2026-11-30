'use strict'

const { CloudError } = require('./service.cjs')
const HEADERS = Object.freeze({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff' })
const reply = (statusCode, body) => ({ statusCode, headers: { ...HEADERS }, body: JSON.stringify(body) })
const MAX_REFERENCE_BASE64 = Math.ceil(1048576 / 3) * 4
const contractErrors = new Map(Object.entries({
  invalid_json:400, invalid_body:400, invalid_audio:400, unauthenticated:401, token_expired:401,
  insufficient_credits:402, cloud_access_denied:403, consent_required:403, consent_revoked:403,
  not_found:404, job_not_found:404, idempotency_conflict:409, output_unavailable:410, body_too_large:413,
  rate_limited:429, cloud_unavailable:503, capacity_unavailable:503, storage_unavailable:503,
}))
const internalErrors = new Map(Object.entries({
  invalid_request:'invalid_body', invalid_reference:'invalid_body', verified_permission_required:'consent_required',
  reference_not_available:'not_found', spending_frozen:'cloud_access_denied', storage_forbidden:'cloud_access_denied',
  concurrency_limited:'rate_limited', cloud_worker_not_ready:'capacity_unavailable',
  provider_timeout:'capacity_unavailable', storage_timeout:'storage_unavailable', reference_cleanup_unconfirmed:'storage_unavailable',
  database_unavailable:'cloud_unavailable',
}))
const contractCode = code => contractErrors.has(code) ? code : internalErrors.get(code) ?? 'cloud_unavailable'
function contractFailure(error) {
  const code = contractCode(error instanceof CloudError ? error.code : undefined)
  const response = reply(contractErrors.get(code), { error: code })
  if (code === 'rate_limited')
    response.headers['Retry-After'] = String(Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0 ? error.retryAfter : 1)
  return response
}

function contractJob(job) {
  const {id,status,createdAt,updatedAt,reservedCredits,chargedCredits,error,outputExpiresAt} = job
  return {id,status,createdAt,updatedAt:updatedAt??createdAt,reservedCredits,chargedCredits,
    ...(error&&error!=='cancelled'&&{error:contractCode(error)}),
    ...(outputExpiresAt!=null&&{outputExpiresAt})}
}

/** Offline handler factory. Deliberately NOT exported from netlify/functions.
 * Enable only after durable adapters, edge request limits and security review.
 */
function routeCloud({ service, enabled = false } = {}, production) {
  return async function handleCloudAi(event, identity) {
    if (!enabled || !service) return reply(503, { error: 'cloud_unavailable' })
    try {
      const path = event.path
      const method = event.httpMethod
      let operations, args
      if (production) {
        if (typeof identity?.accountId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(identity.accountId))
          return reply(401, { error: 'unauthenticated' })
        const scopes = identity.scopes
        if (/^\/cloud-ai\/(references|jobs)(?:\/|$)/.test(path) &&
            !(Array.isArray(scopes) ? scopes.includes('cloud-ai:generate') : scopes instanceof Set && scopes.has('cloud-ai:generate')))
          return reply(403, { error: 'cloud_access_denied' })
        operations = service.forVerifiedAccount(identity.accountId)
        args = []
      } else {
        const auth = event.headers?.authorization || event.headers?.Authorization
        if (typeof auth !== 'string' || !/^Bearer [^\s]{1,4096}$/.test(auth)) return reply(401, { error: 'unauthenticated' })
        operations = service
        args = [auth.slice(7)]
      }
      const tooLarge = () => reply(413, { error: production ? 'body_too_large' : 'invalid_body' })
      const invalidTransport = () => production ? reply(400, { error: 'invalid_body' }) : tooLarge()
      const jobReply = job => {
        const { updatedAt, ...legacyJob } = job
        const response = reply(200, production ? contractJob(job) : legacyJob)
        if (production && ['queued','starting','running'].includes(job.status)) response.headers['Retry-After'] = '1'
        return response
      }
      if (path === '/cloud-ai/capacity' && operations.requestCapacity) {
        if (method === 'GET') return reply(200, await operations.capacityStatus(...args))
        if (method === 'POST') {
          if (event.isBase64Encoded || event.body) return reply(400, { error: 'invalid_body' })
          return reply(200, await operations.requestCapacity(...args))
        }
      }
      if (path === '/cloud-ai/balance' && method === 'GET') return reply(200, await operations.balance(...args))
      if (production && path === '/cloud-ai/consents' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string') return invalidTransport()
        if (Buffer.byteLength(event.body) > 1024) return tooLarge()
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        const { consentId, expiresAt } = await operations.recordConsent(input)
        return reply(200, { consentId, expiresAt })
      }
      const consent = production && /^\/cloud-ai\/consents\/([a-zA-Z0-9_-]{1,100})$/.exec(path || '')
      if (consent && method === 'DELETE') {
        await operations.revokeConsent(consent[1])
        return reply(200, { revoked: true })
      }
      if (production && path === '/cloud-ai/account/data' && method === 'DELETE') {
        if (!operations.requestAccountDeletion) return reply(503, { error: 'cloud_unavailable' })
        return reply(202, await operations.requestAccountDeletion())
      }
      if (operations.authorizeReference && path === '/cloud-ai/references' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string') return invalidTransport()
        if (Buffer.byteLength(event.body) > 1024) return tooLarge()
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        const grant = await operations.authorizeReference(...args, input)
        return reply(200, production ? { referenceId:grant.referenceId, uploadExpiresAt:grant.expiresAt } : grant)
      }
      const ref = operations.stageReference && /^\/cloud-ai\/references\/([a-zA-Z0-9_-]{1,100})$/.exec(path || '')
      if (ref && method === 'POST') {
        const body = event.body
        if (event.isBase64Encoded !== true || typeof body !== 'string' || !body.length) return invalidTransport()
        if (body.length > MAX_REFERENCE_BASE64) return tooLarge()
        const bytes = Buffer.from(body, 'base64')
        if (bytes.length > 1048576) return tooLarge()
        if (bytes.toString('base64') !== body) return reply(400, { error: 'invalid_audio' })
        await operations.stageReference(...args, ref[1], bytes)
        return reply(200, { staged: true })
      }
      if (ref && method === 'DELETE') {
        await operations.releaseUnclaimed(...args, ref[1])
        return reply(200, { released: true })
      }
      if (production && path === '/cloud-ai/jobs' && method === 'GET') {
        const key = event.queryStringParameters?.idempotencyKey
        if (typeof key !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key))
          return reply(404, { error: 'job_not_found' })
        return jobReply(await operations.findJob(key))
      }
      if (path === '/cloud-ai/jobs' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string') return invalidTransport()
        if (Buffer.byteLength(event.body) > 4096) return tooLarge()
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        if (production && (typeof input?.idempotencyKey !== 'string' ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.idempotencyKey)))
          return reply(400, { error: 'invalid_body' })
        return jobReply(await operations.createJob(...args, input))
      }
      const match = /^\/cloud-ai\/jobs\/([a-zA-Z0-9_-]{1,100})(\/audio)?$/.exec(path || '')
      if (match && !match[2] && method === 'GET') return jobReply(await operations.getJob(...args, match[1]))
      if (match && !match[2] && method === 'DELETE') return jobReply(await operations.cancelJob(...args, match[1]))
      if (match?.[2] && method === 'GET') {
        const wav = Buffer.from(await operations.readOutput(...args, match[1]))
        return { statusCode: 200, headers: { ...HEADERS, 'Content-Type': 'audio/wav', 'Content-Length': String(wav.length) },
          isBase64Encoded: true, body: wav.toString('base64') }
      }
      return reply(404, { error: 'not_found' })
    } catch (error) {
      if (production) return contractFailure(error)
      if (error instanceof CloudError) return reply(error.status, { error: error.code })
      return reply(503, { error: 'cloud_unavailable' })
    }
  }
}

const createCloudHandler = options => routeCloud(options, false)
const createVerifiedCloudHandler = options => routeCloud(options, true)
module.exports = { createCloudHandler, createVerifiedCloudHandler }
