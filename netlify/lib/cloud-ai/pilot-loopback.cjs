'use strict'
const { createServer } = require('node:https')
const { once } = require('node:events')

const reference = /^\/cloud-ai\/references\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const jsonPost = new Map([['/cloud-ai/references',1024],['/cloud-ai/jobs',4096]])

async function listenPilotDesktop({ tls, handle, port = 45484, extraPostLimit = () => 0 }) {
  if (!tls?.cert || !tls.key || typeof handle !== 'function' ||
      !Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('desktop_pilot_configuration')
  const server = createServer({ key:tls.key, cert:tls.cert, minVersion:'TLSv1.3',
    requestTimeout:5000, headersTimeout:5000, keepAliveTimeout:1000, maxHeaderSize:8192 }, async (req,res) => {
    const fail = status => res.writeHead(status,{'Cache-Control':'no-store','Connection':'close'}).end()
    const timer = setTimeout(()=>req.destroy(),8000)
    try {
      if (req.headers.host !== '127.0.0.1:'+server.address().port || req.headers.origin ||
          req.headers['transfer-encoding'] || req.headers['content-encoding']) return fail(403)
      const method = req.method
      if (!['GET','POST','DELETE'].includes(method) || !req.url?.startsWith('/cloud-ai/')) return fail(404)
      const auth = req.headers.authorization
      if (typeof auth !== 'string' || !/^Bearer [^\s]{1,4096}$/.test(auth)) return fail(401)
      const staged = method === 'POST' && reference.test(req.url)
      const limit = staged ? 1048576 : method === 'POST' ? jsonPost.get(req.url) ?? extraPostLimit(req.url) : 0
      const bytes = Number(req.headers['content-length'] ?? '0')
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit ||
          (limit > 0 && req.headers['content-type'] !== (staged ? 'audio/wav' : 'application/json'))) return fail(400)
      const body = []
      let length = 0
      for await (const part of req) {
        length += part.length
        if (length > bytes) { req.destroy(); return }
        body.push(part)
      }
      if (length !== bytes) return fail(400)
      const input = Buffer.concat(body,length)
      const reply = await handle({ path:req.url, httpMethod:method, headers:{authorization:auth},
        body:input.toString(staged?'base64':'utf8'), isBase64Encoded:staged })
      res.writeHead(reply.statusCode,reply.headers).end(reply.isBase64Encoded ?
        Buffer.from(reply.body,'base64') : reply.body)
    } catch { if (!res.headersSent) fail(503); else res.destroy() }
    finally { clearTimeout(timer) }
  })
  await once(server.listen(port,'127.0.0.1'),'listening')
  return server
}

module.exports={listenPilotDesktop}
