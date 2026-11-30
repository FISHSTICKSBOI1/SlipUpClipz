'use strict'

const { CloudError } = require('./service.cjs')
const HEADERS = Object.freeze({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff' })
const reply = (statusCode, body) => ({ statusCode, headers: { ...HEADERS }, body: JSON.stringify(body) })
const MAX_REFERENCE_BASE64 = Math.ceil(1048576 / 3) * 4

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
        const response = reply(200, job)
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
      if (production && path === '/cloud-ai/account/data' && method === 'DELETE') {
        if (!operations.requestAccountDeletion) return reply(503, { error: 'cloud_unavailable' })
        return reply(202, await operations.requestAccountDeletion())
      }
      if (operations.authorizeReference && path === '/cloud-ai/references' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string') return invalidTransport()
        if (Buffer.byteLength(event.body) > 1024) return tooLarge()
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        return reply(200, await operations.authorizeReference(...args, input))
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
      if (error instanceof CloudError) return reply(error.status, { error: error.code })
      return reply(503, { error: 'cloud_unavailable' })
    }
  }
}

const createCloudHandler = options => routeCloud(options, false)
const createVerifiedCloudHandler = options => routeCloud(options, true)
module.exports = { createCloudHandler, createVerifiedCloudHandler }
