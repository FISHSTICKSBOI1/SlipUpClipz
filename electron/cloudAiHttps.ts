import { request } from 'node:https'
import { Readable } from 'node:stream'
import { CloudDesktopError, type CloudRequest } from './cloudAiClient.ts'

function allowedRoute(method: CloudRequest['method'], path: string) {
  if (path === '/cloud-ai/balance') return method === 'GET'
  if (path === '/cloud-ai/jobs') return method === 'POST'
  const job = /^\/cloud-ai\/jobs\/[a-zA-Z0-9_-]{1,100}(\/audio)?$/.exec(path)
  return !!job && (method === 'GET' || (method === 'DELETE' && !job[1]))
}

/** The origin and optional private trust root come from main-process configuration. */
export function createCloudAiHttps(origin: string, ca?: string) {
  let base: URL
  try { base = new URL(origin) } catch { throw new CloudDesktopError('invalid_cloud_origin') }
  if (base.protocol !== 'https:' || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) throw new CloudDesktopError('invalid_cloud_origin')
  return async ({ path, method, headers, body, signal }: CloudRequest): Promise<Response> => {
    if (!allowedRoute(method, path) || (method === 'POST'
      ? typeof body !== 'string' || Buffer.byteLength(body) > 4096 : body !== undefined)) {
      throw new CloudDesktopError('invalid_cloud_route')
    }
    return new Promise((resolve, reject) => {
      const fail = () => reject(new CloudDesktopError('cloud_unavailable'))
      const req = request(new URL(path, base), {
        method, signal, ca, rejectUnauthorized: true,
        headers: {
          authorization: headers.authorization,
          'Accept-Encoding': 'identity',
          ...(body !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0
        const encoding = incoming.headers['content-encoding']
        // Never follow a redirect or forward the bearer to another host.
        if (status < 200 || (status >= 300 && status < 400) || status > 599
          || (encoding !== undefined && encoding !== 'identity')) {
          incoming.destroy()
          fail()
          return
        }
        const responseHeaders = new Headers()
        try {
          for (const name of ['content-type', 'content-length']) {
            const value = incoming.headers[name]
            if (typeof value === 'string') responseHeaders.set(name, value)
          }
          const stream = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming)
          if (!stream) incoming.resume()
          resolve(new Response(stream as ReadableStream<Uint8Array> | null, { status, headers: responseHeaders }))
        } catch {
          incoming.destroy()
          fail()
        }
      })
      req.once('error', fail)
      req.end(body)
    })
  }
}
