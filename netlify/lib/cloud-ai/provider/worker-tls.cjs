'use strict'

const https = require('node:https')
const { TLSSocket, createSecureContext } = require('node:tls')
const { createHash } = require('node:crypto')
const { error } = require('./protocol.cjs')
const { createController } = require('./controller.cjs')

const ROUTE = '/internal/cloud-ai/worker'
const MAX_FRAME = 16384 // Control messages only. Audio uses the media broker.
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

function credentials(tls) {
  if (!tls?.key || !tls.cert || !tls.ca) throw error('controller_configuration')
  return {key:tls.key,cert:tls.cert,ca:tls.ca,minVersion:'TLSv1.3',rejectUnauthorized:true}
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

function createWorkerTlsServer({tls, lookup, repository, clientKey, verifyTermination}) {
  if (typeof verifyTermination !== 'function' || typeof repository?.apply !== 'function') throw error('controller_configuration')
  const controller = createController({repository,clientKey,verifyTermination,
    authenticateWorker:createTlsWorkerAuthenticator({lookup})})
  // Keep the listener dedicated to supervisors. Do not terminate mTLS at a
  // proxy that substitutes request headers for the peer certificate.
  const server = https.createServer({...credentials(tls),requestCert:true,requestTimeout:5000,
    headersTimeout:5000,keepAliveTimeout:1000,handshakeTimeout:5000}, async (req, res) => {
    const reply = (status, body = '') => {
      if (!res.destroyed) res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'}).end(body)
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
  return Object.freeze({async exchange(role, frame) {
    if (role !== 'worker') throw error('controller_authentication')
    const body = JSON.stringify(frame)
    if (Buffer.byteLength(body) > MAX_FRAME) throw error('provider_payload_limit')
    return new Promise((resolve, reject) => {
      const req = https.request(new URL(ROUTE,target), {method:'POST',agent:false,
        secureContext:context,rejectUnauthorized:true,
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}}, res => {
        const chunks = []
        let size = 0
        res.on('data', chunk => {
          size += chunk.length
          if (size > MAX_FRAME) req.destroy()
          else chunks.push(chunk)
        })
        res.once('error', () => reject(error('controller_transport_unavailable')))
        res.once('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            if (res.statusCode === 200) resolve(data)
            else if (res.statusCode === 403) reject(error('controller_authentication'))
            else if (res.statusCode === 409 && typeof data?.code === 'string' && /^controller_[a-z_]+$/.test(data.code)) reject(error(data.code))
            else reject(error('controller_transport_unavailable'))
          } catch { reject(error('controller_transport_unavailable')) }
        })
      })
      const timer = setTimeout(() => req.destroy(),5000)
      req.once('error', () => reject(error('controller_transport_unavailable')))
      req.once('close', () => clearTimeout(timer))
      req.end(body)
    })
  }})
}

module.exports = {createWorkerTlsServer,createWorkerTlsTransport}
