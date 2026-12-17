import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto'
import { createServer } from 'node:http'
import { CloudDesktopError, readCloudResponse, type CloudAccess } from './cloudAiClient.ts'
import { cloudHttpsOrigin, requestCloudHttps } from './cloudAiHttps.ts'

export type CloudAuthConfig = { issuer: string; clientId: string; audience: string }
export type CloudRefresh = { account: string; token: string }
export type CloudRefreshStore = {
  checkAvailable: () => void
  read: () => Promise<CloudRefresh | null>
  write: (record: CloudRefresh, signal?: AbortSignal) => Promise<void>
  clear: () => Promise<void>
}

type Callback = { redirectUri: string; code: Promise<string>; close: () => void }
type AuthOptions = CloudAuthConfig & {
  openBrowser: (url: string) => Promise<void>
  store: CloudRefreshStore
  onAccountEnded: (account: string) => void
  transport?: typeof requestCloudHttps
  listen?: typeof listenForCloudCode
}
const CALLBACK_PATH = '/cloud-ai/callback'
const MAX_TOKEN_LIFETIME = 900
const TOKEN = /^[\x21-\x7e]{1,4096}$/
const simpleSegment = /^[A-Za-z0-9_-]+$/

function authError(code = 'auth_unavailable') {
  return new CloudDesktopError(code)
}

function checkAttempt(signal: AbortSignal) {
  if (signal.aborted) throw authError('sign_in_cancelled')
}

function equal(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function cloudCallbackResult(method: string | undefined, target: string | undefined,
  host: string | undefined, redirectUri: string, state: string) {
  const expected = new URL(redirectUri)
  if (method !== 'GET' || host !== expected.host || !target?.startsWith(CALLBACK_PATH + '?') || target.length > 8192) return null
  const url = new URL(target, expected)
  const actualState = url.searchParams.getAll('state')
  if (url.pathname !== expected.pathname || url.hash || actualState.length !== 1 || !equal(actualState[0], state)) return null
  const codes = url.searchParams.getAll('code')
  const errors = url.searchParams.getAll('error')
  if (codes.length === 1 && TOKEN.test(codes[0]) && errors.length === 0) return { code: codes[0] }
  if (codes.length === 0 && errors.length === 1) return { error: 'sign_in_denied' }
  return null
}

export async function listenForCloudCode(state: string, signal: AbortSignal): Promise<Callback> {
  if (signal.aborted) throw authError('sign_in_cancelled')
  let redirectUri = ''
  let settled = false
  let resolveCode!: (code: string) => void
  let rejectCode!: (error: CloudDesktopError) => void
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject })
  void code.catch(() => {})
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
    const result = !settled && redirectUri && cloudCallbackResult(req.method, req.url, req.headers.host, redirectUri, state)
    if (!result) {
      res.writeHead(400, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end('Invalid sign-in response.')
      return
    }
    settled = true
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', Connection: 'close' })
    res.once('finish', () => server.closeAllConnections())
    res.end(result.code ? 'Return to SlipUpClipz to finish signing in.' : 'Sign-in was declined. Return to SlipUpClipz.')
    if (result.code) resolveCode(result.code)
    else rejectCode(authError(result.error))
    stop()
  })
  const cancel = () => finish('sign_in_cancelled')
  const timer = setTimeout(() => finish('sign_in_timeout'), 180_000)
  function stop() {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    server.close()
    server.closeIdleConnections()
  }
  function finish(reason: string) {
    if (settled) return
    settled = true
    rejectCode(authError(reason))
    stop()
    server.closeAllConnections()
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(authError('sign_in_cancelled'))
      const onError = (error: Error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
      server.once('error', onError)
      signal.addEventListener('abort', onAbort, { once: true })
      server.listen({ host: '127.0.0.1', port: 0, signal }, () => {
        signal.removeEventListener('abort', onAbort)
        server.removeListener('error', onError)
        resolve()
      })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw authError()
    redirectUri = 'http://127.0.0.1:' + address.port + CALLBACK_PATH
    server.on('error', () => finish('auth_unavailable'))
    return { redirectUri, code, close: cancel }
  } catch {
    finish(signal.aborted ? 'sign_in_cancelled' : 'auth_unavailable')
    throw authError(signal.aborted ? 'sign_in_cancelled' : 'auth_unavailable')
  }
}

function accountKey(config: CloudAuthConfig, subject: string) {
  return createHash('sha256').update(JSON.stringify([config.issuer, config.clientId, config.audience, subject])).digest('hex')
}

function jsonObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw authError()
  return value as Record<string, unknown>
}

export function createCloudAiAuth(options: AuthOptions) {
  const issuer = cloudHttpsOrigin(options.issuer)
  const config = { issuer: issuer.href, clientId: options.clientId, audience: options.audience }
  const transport = options.transport ?? requestCloudHttps
  let access: CloudAccess | null = null
  let credential: CloudRefresh | null = null
  let scope = new AbortController()
  let tail = Promise.resolve<unknown>(undefined)
  let interactive: AbortController | undefined
  let stopPending = false
  let keys: { values: unknown[]; until: number } | undefined

  function serialize<T>(operation: () => Promise<T>) {
    const pending = tail.then(operation)
    tail = pending.catch(() => {})
    return pending
  }

  async function authRequest(path: string, signal: AbortSignal, form?: Record<string, string>) {
    const body = form && new URLSearchParams(form).toString()
    const limited = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
    try {
      const response = await transport(new URL(path, issuer), { signal: limited, method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {} }, body)
      if (path === '/oauth/revoke' && response.status === 200) {
        void response.body?.cancel().catch(() => {})
        return {}
      }
      if (![200, 400, 403].includes(response.status)
        || response.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
        void response.body?.cancel().catch(() => {})
        throw authError()
      }
      const value = jsonObject((await readCloudResponse(response, 64 * 1024, limited)).toString('utf8'))
      if (response.status === 200) return value
      throw authError(path === '/oauth/token' && value.error === 'invalid_grant' ? 'invalid_grant' : 'auth_unavailable')
    } catch (error) {
      if (error instanceof CloudDesktopError && error.code === 'invalid_grant') throw error
      throw authError(signal.aborted ? 'sign_in_cancelled' : 'auth_unavailable')
    }
  }

  async function keySet(signal: AbortSignal) {
    const jwks = await authRequest('/.well-known/jwks.json', signal)
    if (!Array.isArray(jwks.keys) || jwks.keys.length > 32) throw authError('invalid_auth_token')
    return { values: jwks.keys, until: Date.now() + 300_000 }
  }

  async function verifyToken(token: string, signal: AbortSignal) {
    try {
      const segments = token.split('.')
      if (segments.length !== 3 || segments.some(value => !simpleSegment.test(value))) throw authError('invalid_auth_token')
      const [head, claims, signature] = segments
      const header = jsonObject(Buffer.from(head, 'base64url').toString('utf8'))
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 256
        || header.crit !== undefined) throw authError('invalid_auth_token')
      const matching = (value: unknown): value is { kty: 'RSA'; n: string; e: string } => {
        if (!value || typeof value !== 'object') return false
        const key = value as Record<string, unknown>
        return key.kid === header.kid && key.kty === 'RSA' && (key.use === undefined || key.use === 'sig')
          && (key.alg === undefined || key.alg === 'RS256') && typeof key.n === 'string' && typeof key.e === 'string'
      }
      const cached = keys && keys.until > Date.now()
      if (!cached) keys = await keySet(signal)
      let jwk = keys?.values.find(matching)
      if (!jwk && cached) {
        keys = await keySet(signal)
        jwk = keys.values.find(matching)
      }
      if (!jwk) throw authError('invalid_auth_token')
      const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: jwk.n, e: jwk.e } })
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
        || !verify('RSA-SHA256', Buffer.from(head + '.' + claims), key, Buffer.from(signature, 'base64url'))) {
        throw authError('invalid_auth_token')
      }
      const { iss, aud, sub, iat, exp, nbf } = jsonObject(Buffer.from(claims, 'base64url').toString('utf8'))
      const now = Math.floor(Date.now() / 1000)
      if (iss !== issuer.href || !(aud === config.audience || (Array.isArray(aud) && aud.includes(config.audience)))
        || typeof sub !== 'string' || !sub || sub.length > 256
        || typeof iat !== 'number' || !Number.isSafeInteger(iat) || iat > now
        || typeof exp !== 'number' || !Number.isSafeInteger(exp) || exp <= now || exp - iat > MAX_TOKEN_LIFETIME
        || (nbf !== undefined && (typeof nbf !== 'number' || !Number.isSafeInteger(nbf) || nbf > now))) {
        throw authError('invalid_auth_token')
      }
      return { account: accountKey(config, sub), expiresAt: exp * 1000 }
    } catch (error) {
      if (error instanceof CloudDesktopError) throw error
      throw authError('invalid_auth_token')
    }
  }

  async function revoke(token: string) {
    await authRequest('/oauth/revoke', AbortSignal.timeout(12_000), { client_id: config.clientId, token })
  }

  async function readCredential() {
    if (credential) return credential
    try {
      credential = await options.store.read()
      return credential
    } catch (error) {
      if (error instanceof CloudDesktopError && error.code === 'saved_sign_in_unreadable') throw error
      throw authError('secure_storage_unavailable')
    }
  }

  async function erase(record: CloudRefresh | null) {
    credential = null
    access = null
    try {
      await options.store.clear()
    } catch {
      throw authError('secure_storage_unavailable')
    } finally {
      if (record) options.onAccountEnded(record.account)
    }
  }

  async function exchange(form: Record<string, string>, owner: AbortController, previous?: CloudRefresh,
    signal = owner.signal) {
    const value = await authRequest('/oauth/token', signal, { ...form, client_id: config.clientId })
    const refresh = value.refresh_token
    let persisted = false
    try {
      const token = value.access_token
      if (typeof token !== 'string' || !TOKEN.test(token) || typeof refresh !== 'string' || !TOKEN.test(refresh)
        || previous?.token === refresh || value.token_type !== 'Bearer'
        || typeof value.expires_in !== 'number' || !Number.isSafeInteger(value.expires_in)
        || value.expires_in <= 0 || value.expires_in > MAX_TOKEN_LIFETIME) throw authError('invalid_auth_token')
      const identity = await verifyToken(token, signal)
      if (previous && identity.account !== previous.account) throw authError('invalid_auth_token')
      checkAttempt(signal)
      const next = { account: identity.account, token: refresh }
      try { await options.store.write(next, previous ? undefined : signal) } catch {
        checkAttempt(signal)
        throw authError('secure_storage_unavailable')
      }
      if (!previous && signal.aborted) {
        // Cancellation can race the atomic rename. Remove the uncommitted sign-in before leaving the auth queue.
        await erase(null)
        checkAttempt(signal)
      }
      persisted = true
      credential = next
      checkAttempt(signal)
      access = { ...identity, expiresAt: Math.min(identity.expiresAt, Date.now() + value.expires_in * 1000),
        token, signal: owner.signal }
      return access
    } catch (error) {
      if (!persisted && typeof refresh === 'string' && TOKEN.test(refresh)) await revoke(refresh).catch(() => {})
      if (!persisted && previous && !owner.signal.aborted) {
        scope.abort()
        await erase(previous)
        scope = new AbortController()
      }
      throw error
    }
  }

  async function rotate(owner: AbortController) {
    const previous = await readCredential()
    if (!previous) return null
    try {
      return await exchange({ grant_type: 'refresh_token', refresh_token: previous.token }, owner, previous)
    } catch (error) {
      if (error instanceof CloudDesktopError && error.code === 'invalid_grant') {
        owner.abort()
        await erase(previous)
        if (!stopPending) scope = new AbortController()
        return null
      }
      throw error
    }
  }

  return {
    async signIn(windowSignal?: AbortSignal) {
      if (interactive || stopPending) throw authError('sign_in_in_progress')
      const attempt = new AbortController()
      interactive = attempt
      const lifetime = windowSignal ? AbortSignal.any([windowSignal, attempt.signal]) : attempt.signal
      try {
        return await serialize(async () => {
          checkAttempt(lifetime)
          if (stopPending) throw authError('sign_in_cancelled')
          if (access && access.expiresAt > Date.now() && !access.signal.aborted) return
          if (scope.signal.aborted) scope = new AbortController()
          // Finish any refresh-token rotation against the existing account session.
          const restored = await rotate(scope)
          checkAttempt(lifetime)
          if (restored) return
          options.store.checkAvailable()
          const owner = scope
          const signal = AbortSignal.any([owner.signal, lifetime])
          const verifier = randomBytes(32).toString('base64url')
          const state = randomBytes(32).toString('base64url')
          const listener = await (options.listen ?? listenForCloudCode)(state, signal)
          try {
            const authorize = new URL('/authorize', issuer)
            authorize.search = new URLSearchParams({
              client_id: config.clientId, audience: config.audience, response_type: 'code',
              redirect_uri: listener.redirectUri, state, scope: 'openid offline_access cloud-ai:generate',
              code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
              prompt: 'login',
            }).toString()
            const code = await Promise.race([
              listener.code,
              Promise.resolve().then(() => {
                checkAttempt(signal)
                return options.openBrowser(authorize.href).catch(() => { throw authError() })
              }).then(() => listener.code),
            ])
            checkAttempt(signal)
            await exchange({ grant_type: 'authorization_code', code, code_verifier: verifier,
              redirect_uri: listener.redirectUri }, owner, undefined, signal)
          } finally {
            listener.close()
          }
        })
      } finally {
        interactive = undefined
      }
    },
    cancelSignIn() { interactive?.abort() },
    invalidate(rejected: CloudAccess) {
      if (access === rejected) access = null
    },
    resetSavedSignIn() {
      return serialize(async () => {
        if (interactive || stopPending) throw authError('sign_in_in_progress')
        if (access && access.expiresAt > Date.now() && !access.signal.aborted) throw authError('invalid_request')
        await erase(null)
      })
    },
    session(): Promise<CloudAccess | null> {
      if (stopPending || interactive) return Promise.resolve(null)
      if (access && !access.signal.aborted && access.expiresAt > Date.now()) return Promise.resolve(access)
      return serialize(async () => {
        if (stopPending) return null
        if (access && !access.signal.aborted && access.expiresAt > Date.now()) return access
        if (scope.signal.aborted) scope = new AbortController()
        return rotate(scope)
      })
    },
    refresh(previous: CloudAccess): Promise<CloudAccess> {
      return serialize(async () => {
        if (stopPending || previous.signal !== scope.signal || previous.signal.aborted) throw authError('unauthenticated')
        if (access && access !== previous && access.expiresAt > Date.now()) return access
        const next = await rotate(scope)
        if (!next) throw authError('unauthenticated')
        return next
      })
    },
    async signOut() {
      if (stopPending) throw authError('sign_out_in_progress')
      stopPending = true
      interactive?.abort()
      scope.abort()
      try {
        await serialize(async () => {
          let previous: CloudRefresh | null = null
          try {
            previous = await readCredential()
          } finally {
            const [cleared, revoked] = await Promise.allSettled([
              erase(previous), previous && revoke(previous.token),
            ])
            if (cleared.status === 'rejected') throw cleared.reason
            if (revoked.status === 'rejected') throw authError('sign_out_revoke_failed')
          }
        })
      } finally {
        scope = new AbortController()
        stopPending = false
      }
    },
    stop() {
      stopPending = true
      interactive?.abort()
      scope.abort()
      access = null
      credential = null
    },
  }
}
