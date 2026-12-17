'use strict'

const https = require('node:https')
const { TLSSocket, createSecureContext } = require('node:tls')
const { createHash } = require('node:crypto')
const { error } = require('./protocol.cjs')
const { createController } = require('./controller.cjs')
const { createPilotEnrollmentRoute } = require('./pilot-enrollment-route.cjs')

const ROUTE = '/internal/cloud-ai/worker'
const PILOT_ROUTE = /^\/internal\/cloud-ai\/pilot\/(assignment|(?:reference|result)\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/
const MAX_FRAME = 16384 // Control messages only. Audio uses the media broker.
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

function credentials(tls) {
  if (!tls?.key || !tls.cert || !tls.ca) throw error('controller_configuration')
  return {key:tls.key,cert:tls.cert,ca:tls.ca,minVersion:'TLSv1.3',rejectUnauthorized:true}
}

function createWorkerEnrollmentListener({tls, ...options}) {
  const handle = createPilotEnrollmentRoute(options)
  const server = https.createServer({...credentials(tls), requestCert:false,
    headersTimeout:5000, requestTimeout:5000, handshakeTimeout:5000,
    connectionsCheckingInterval:1000, keepAliveTimeout:1000}, handle)
  return Object.freeze({
    listen: (port, callback) => server.listen(port, '127.0.0.1', callback),
    close: callback => server.close(callback),
  })
}

// Resolve only active pins from a trusted inventory, on every request including
// requests on an existing connection. A replacement host gets a new worker ID.
function createTlsWorkerAuthenticator({lookup, now = Date.now}) {
  if (typeof lookup !== 'function') throw error('controller_configuration')
  return async (socket, {signal} = {}) => {
    if (!(socket instanceof TLSSocket) || !socket.authorized || socket.destroyed) return null
    const certificate = socket.getPeerX509Certificate()
    if (!certificate || !Number.isFinite(Date.parse(certificate.validTo))) return null
    const pin = createHash('sha256').update(certificate.raw).digest('hex')
    const credential = await lookup(pin, {signal})
    if (!Number.isSafeInteger(credential?.expiresAt)) return null
    const expiresAt = Math.min(credential.expiresAt, Date.parse(certificate.validTo))
    if (signal?.aborted || socket.destroyed || credential?.revoked !== false ||
        !uuid(credential?.id) || !uuid(credential.hostGeneration) ||
        !Buffer.isBuffer(credential.key) || credential.key.length !== 32 ||
        !Number.isSafeInteger(expiresAt) || now() < Date.parse(certificate.validFrom) || expiresAt <= now()) return null
    return {id:credential.id,key:credential.key,expiresAt,hostGeneration:credential.hostGeneration,
      credentialPin:pin}
  }
}

function createWorkerTlsServer({tls, lookup, repository, clientKey, verifyTermination, pilot}) {
  if (typeof verifyTermination !== 'function' || typeof repository?.apply !== 'function') throw error('controller_configuration')
  const authenticateWorker=createTlsWorkerAuthenticator({lookup})
  const controller = createController({repository,clientKey,verifyTermination,
    requireTerminationReceipt: Boolean(pilot), authenticateWorker})
  // Keep the listener dedicated to supervisors. Do not terminate mTLS at a
  // proxy that substitutes request headers for the peer certificate.
  const server = https.createServer({...credentials(tls),requestCert:true,requestTimeout:5000,
    headersTimeout:5000,keepAliveTimeout:1000,handshakeTimeout:5000}, async (req, res) => {
    const reply = (status, body = '') => {
      if (!res.destroyed) res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'}).end(body)
    }
    const route = pilot && req.method === 'POST' && PILOT_ROUTE.exec(req.url)
    if (route) {
      const abort = new AbortController()
      if (pilot.abortOnDisconnect) res.once('close', () => abort.abort())
      const timeout = route[1] === 'assignment' && pilot.assignmentHoldMs || 8000
      const timer = setTimeout(() => {
        abort.abort()
        if (timeout === 8000) req.destroy()
        else res.destroy()
      }, timeout)
      let releaseUpload
      try {
        const worker = await authenticateWorker(req.socket, { signal: abort.signal })
        if (!worker) { req.resume(); reply(403); return }
        const [operation, executionId] = route[1].split('/')
        const metadata = operation === 'result' ? { generationId: req.headers['x-pilot-generation'],
          leaseId: req.headers['x-pilot-lease'], sha256: req.headers['x-pilot-sha256'] } : undefined
        if (operation === 'result') releaseUpload = await pilot.authorizeUpload({ worker, executionId, metadata, signal: abort.signal })
        const chunks = []
        let size = 0
        const max = operation === 'result' ? 12 * 1024 * 1024 : 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > max) { req.destroy(); return }
          chunks.push(chunk)
        }
        const value = await pilot.handleWorker({ worker, operation, executionId, metadata, bytes: Buffer.concat(chunks, size),
          signal: abort.signal })
        if (pilot.assignmentHoldMs && operation === 'assignment') abort.signal.throwIfAborted()
        if (operation === 'reference') {
          res.writeHead(200, {'content-type':'audio/wav','cache-control':'no-store'}).end(value)
        } else reply(200, JSON.stringify(value))
      } catch { req.resume(); reply(403) }
      finally { releaseUpload?.(); clearTimeout(timer) }
      return
    }
    if (req.method !== 'POST' || req.url !== ROUTE || req.headers['content-type'] !== 'application/json') {
      req.resume()
      reply(404)
      return
    }
    const deadline = setTimeout(() => req.destroy(), 5000)
    try {
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > MAX_FRAME) { req.destroy(); return }
        parts.push(chunk)
      }
      let frame
      try { frame = JSON.parse(Buffer.concat(parts).toString('utf8')) }
      catch { reply(400); return }
      try {
        const response = await controller.exchange('worker',frame,req.socket)
        reply(200,JSON.stringify(response))
      } catch (e) {
        const code = typeof e?.code === 'string' && /^controller_[a-z_]+$/.test(e.code)
          ? e.code : 'controller_authentication'
        reply(code === 'controller_authentication' ? 403 : 409,JSON.stringify({code}))
      }
    } catch { req.destroy() }
    finally { clearTimeout(deadline) }
  })
  return {server,controller}
}

// Drop-in exchange transport for createChannel's existing encrypted frames.
function createWorkerTlsTransport({tls, origin}) {
  let target
  try { target = new URL(origin) } catch { throw error('controller_configuration') }
  if (target.protocol !== 'https:' || target.username || target.password ||
      target.pathname !== '/' || target.search || target.hash) throw error('controller_configuration')
  const context = createSecureContext(credentials(tls))
  function request(path, body, binary, maxBytes) {
    return new Promise((resolve, reject) => {
      const req = https.request(new URL(path,target), {method:'POST',agent:false,
        secureContext:context,rejectUnauthorized:true,
        headers:{'content-type':path === ROUTE ? 'application/json' : 'application/octet-stream',
          'content-length':Buffer.byteLength(body)}}, res => {
        const chunks = []
        let size = 0
        res.on('data', chunk => {
          size += chunk.length
          if (size > maxBytes) req.destroy()
          else chunks.push(chunk)
        })
        res.once('error', () => reject(error('controller_transport_unavailable')))
        res.once('end', () => {
          try {
            if (res.statusCode === 403) {
              reject(error('controller_authentication'))
              return
            }
            if (binary && res.statusCode === 200 && res.headers['content-type'] === 'audio/wav') {
              resolve(Buffer.concat(chunks, size))
              return
            }
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (res.statusCode === 200) resolve(data)
            else if (res.statusCode === 409 && typeof data?.code === 'string' && /^controller_[a-z_]+$/.test(data.code)) reject(error(data.code))
            else reject(error('controller_transport_unavailable'))
          } catch { reject(error('controller_transport_unavailable')) }
        })
      })
      const timer = setTimeout(() => req.destroy(),path === ROUTE ? 5000 : 8000)
      req.once('error', () => reject(error('controller_transport_unavailable')))
      req.once('close', () => clearTimeout(timer))
      req.end(body)
    })
  }
  return Object.freeze({
    async exchange(role, frame) {
      if (role !== 'worker') throw error('controller_authentication')
      const body = JSON.stringify(frame)
      if (Buffer.byteLength(body) > MAX_FRAME) throw error('provider_payload_limit')
      return request(ROUTE, body, false, MAX_FRAME)
    },
    async pilot(operation, executionId, bytes = Buffer.alloc(0)) {
      const path = '/internal/cloud-ai/pilot/' + operation + (executionId ? '/' + executionId : '')
      if (!PILOT_ROUTE.test(path) || !Buffer.isBuffer(bytes) ||
          bytes.length > (operation === 'result' ? 12 * 1024 * 1024 : 0)) throw error('controller_invalid_request')
      return request(path, bytes, operation === 'reference', operation === 'reference' ? 1048576 : MAX_FRAME)
    },
  })
}

module.exports = {createWorkerTlsServer,createWorkerTlsTransport,createWorkerEnrollmentListener}
