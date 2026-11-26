'use strict'

const { CloudError } = require('./service.cjs')
const HEADERS = Object.freeze({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff' })
const reply = (statusCode, body) => ({ statusCode, headers: { ...HEADERS }, body: JSON.stringify(body) })
const MAX_REFERENCE_BASE64 = Math.ceil(1048576 / 3) * 4

/** Offline handler factory. Deliberately NOT exported from netlify/functions.
 * Enable only after durable adapters, edge request limits and security review.
 */
function createCloudHandler({ service, enabled = false } = {}) {
  return async event => {
    if (!enabled || !service) return reply(503, { error: 'cloud_unavailable' })
    try {
      const auth = event.headers?.authorization || event.headers?.Authorization
      if (typeof auth !== 'string' || !/^Bearer [^\s]{1,4096}$/.test(auth)) return reply(401, { error: 'unauthenticated' })
      const token = auth.slice(7)
      const path = event.path
      const method = event.httpMethod
      if (path === '/cloud-ai/capacity' && service.requestCapacity) {
        if (method === 'GET') return reply(200, await service.capacityStatus(token))
        if (method === 'POST') {
          if (event.isBase64Encoded || event.body) return reply(400, { error: 'invalid_body' })
          return reply(200, await service.requestCapacity(token))
        }
      }
      if (path === '/cloud-ai/balance' && method === 'GET') return reply(200, await service.balance(token))
      if (service.authorizeReference && path === '/cloud-ai/references' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string' || Buffer.byteLength(event.body) > 1024) {
          return reply(413, { error: 'invalid_body' })
        }
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        return reply(200, await service.authorizeReference(token, input))
      }
      const ref = service.stageReference && /^\/cloud-ai\/references\/([a-zA-Z0-9_-]{1,100})$/.exec(path || '')
      if (ref && method === 'POST') {
        const body = event.body
        if (event.isBase64Encoded !== true || typeof body !== 'string' || !body.length || body.length > MAX_REFERENCE_BASE64) {
          return reply(413, { error: 'invalid_body' })
        }
        const bytes = Buffer.from(body, 'base64')
        if (bytes.toString('base64') !== body) return reply(400, { error: 'invalid_audio' })
        await service.stageReference(token, ref[1], bytes)
        return reply(200, { staged: true })
      }
      if (ref && method === 'DELETE') {
        await service.releaseUnclaimed(token, ref[1])
        return reply(200, { released: true })
      }
      if (path === '/cloud-ai/jobs' && method === 'POST') {
        if (event.isBase64Encoded || typeof event.body !== 'string' || Buffer.byteLength(event.body) > 4096) {
          return reply(413, { error: 'invalid_body' })
        }
        let input
        try { input = JSON.parse(event.body) } catch { return reply(400, { error: 'invalid_json' }) }
        return reply(200, await service.createJob(token, input))
      }
      const match = /^\/cloud-ai\/jobs\/([a-zA-Z0-9_-]{1,100})(\/audio)?$/.exec(path || '')
      if (match && !match[2] && method === 'GET') return reply(200, await service.getJob(token, match[1]))
      if (match && !match[2] && method === 'DELETE') return reply(200, await service.cancelJob(token, match[1]))
      if (match?.[2] && method === 'GET') {
        const wav = await service.readOutput(token, match[1])
        return { statusCode: 200, headers: { ...HEADERS, 'Content-Type': 'audio/wav' },
          isBase64Encoded: true, body: Buffer.from(wav).toString('base64') }
      }
      return reply(404, { error: 'not_found' })
    } catch (error) {
      if (error instanceof CloudError) return reply(error.status, { error: error.code })
      return reply(503, { error: 'cloud_unavailable' })
    }
  }
}

module.exports = { createCloudHandler }
