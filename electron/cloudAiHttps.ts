import { request, type RequestOptions } from 'node:https'
import { Readable } from 'node:stream'
import { CloudDesktopError, type CloudRequest } from './cloudAiClient.ts'
import { MAX_WAV_BYTES } from '../shared/aiReference.ts'

const uuid = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
const lookup = new RegExp('^/cloud-ai/jobs\\?idempotencyKey=' + uuid + '$')

function allowedRoute(method: CloudRequest['method'], path: string) {
  if (path === '/cloud-ai/balance') return method === 'GET'
  if (path === '/cloud-ai/jobs') return method === 'POST'
  if (lookup.test(path)) return method === 'GET'
  if (path === '/cloud-ai/references' || path === '/cloud-ai/consents') return method === 'POST'
  if (path === '/cloud-ai/account/data' || /^\/cloud-ai\/consents\/[a-zA-Z0-9_-]{1,100}$/.test(path)) return method === 'DELETE'
  if (isReference(path)) return method === 'POST' || method === 'DELETE'
  const job = /^\/cloud-ai\/jobs\/[a-zA-Z0-9_-]{1,100}(\/audio)?$/.exec(path)
  return !!job && (method === 'GET' || (method === 'DELETE' && !job[1]))
}

function isReference(path: string) {
  return /^\/cloud-ai\/references\/[a-zA-Z0-9_-]{1,100}$/.test(path)
}

export function cloudHttpsOrigin(origin: string) {
  let base: URL
  try { base = new URL(origin) } catch { throw new CloudDesktopError('invalid_cloud_origin') }
  if (base.protocol !== 'https:' || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) throw new CloudDesktopError('invalid_cloud_origin')
  return base
}

/** The origin and optional private trust root come from main-process configuration. */
export function createCloudAiHttps(origin: string, ca?: string, transport = requestCloudHttps) {
  const base = cloudHttpsOrigin(origin)
  if ((base.hostname === '127.0.0.1' || base.hostname === '[::1]' || base.hostname === 'localhost') && !ca) {
    // Default trust cannot be used for a dev CA. Existing callers get the same redacted connectivity error.
    return async () => { throw new CloudDesktopError('cloud_unavailable') }
  }
  return async ({ path, method, headers, body, signal }: CloudRequest): Promise<Response> => {
    const bodyAllowed = method !== 'POST' ? body === undefined : isReference(path)
      ? body instanceof Uint8Array && body.byteLength > 0 && body.byteLength <= MAX_WAV_BYTES
      : typeof body === 'string' && Buffer.byteLength(body) <= (path === '/cloud-ai/jobs' ? 4096 : 1024)
    if (!allowedRoute(method, path) || !bodyAllowed || !/^Bearer [\x21-\x7e]{1,4096}$/.test(headers.authorization)) {
      throw new CloudDesktopError('invalid_cloud_route')
    }
    return transport(new URL(path, base), { method, signal, ca, headers: { authorization: headers.authorization,
      ...(body !== undefined && { 'Content-Type': typeof body === 'string' ? 'application/json' : 'audio/wav' }),
    } }, body)
  }
}

export function requestCloudHttps(url: URL, options: RequestOptions, body?: string | Uint8Array, httpsRequest = request): Promise<Response> {
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    return Promise.reject(new CloudDesktopError('cloud_unavailable'))
  }
  return new Promise((resolve, reject) => {
      const fail = () => reject(new CloudDesktopError('cloud_unavailable'))
      const req = httpsRequest(url, {
        ...options,
        rejectUnauthorized: true,
        headers: {
          ...options.headers,
          'Accept-Encoding': 'identity',
          ...(body !== undefined && { 'Content-Length': Buffer.byteLength(body) }),
        },
      }, incoming => {
        const status = incoming.statusCode ?? 0
        const encoding = incoming.headers['content-encoding']
        // Never follow a redirect or forward the bearer to another host.
        if (status < 200 || (status >= 300 && status < 400) || status > 599
          || (encoding !== undefined && encoding !== 'identity')) {
          incoming.destroy()
          reject(new CloudDesktopError('cloud_unavailable', status || undefined))
          return
        }
        const responseHeaders = new Headers()
        try {
          for (const name of ['content-type', 'content-length', 'cache-control', 'x-content-type-options', 'retry-after']) {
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
