'use strict'

const { createPublicKey, verify } = require('node:crypto')

const MAX_HEADER_BYTES = 8 * 1024
const MAX_TOKEN_LENGTH = 4096
const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000
const JWKS_FAILURE_BACKOFF_MS = 5_000
const JWKS_STALE_IF_ERROR_MS = 60 * 60 * 1000
const FORBIDDEN_HEADERS = ['jku', 'x5u', 'jwk', 'x5c', 'crit']
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const utf8 = new TextDecoder('utf-8', { fatal: true })

class AuthError extends Error {
  constructor(code = 'unauthenticated') {
    super(code)
    this.name = 'AuthError'
    this.status = 401
    this.code = code
  }
}

class AuthUnavailableError extends Error {
  constructor() {
    super('cloud_unavailable')
    this.name = 'AuthUnavailableError'
    this.status = 503
    this.code = 'cloud_unavailable'
  }
}

function authorizationValues(headers) {
  return Object.entries(headers ?? {})
    .filter(([name]) => name.toLowerCase() === 'authorization')
    .map(([, value]) => value)
}

function bearerParts(headers, multiValueHeaders) {
  const authorization = authorizationValues(headers)
  const [value] = authorization
  if (authorization.length !== 1 || typeof value !== 'string' || Buffer.byteLength(value) > MAX_HEADER_BYTES) {
    throw new AuthError()
  }
  const multiAuthorization = authorizationValues(multiValueHeaders)
  const [values] = multiAuthorization
  if (multiAuthorization.length &&
      (multiAuthorization.length !== 1 || !Array.isArray(values) || values.length !== 1 || values[0] !== value)) {
    throw new AuthError()
  }

  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(value)
  if (!match || match[1].length > MAX_TOKEN_LENGTH) throw new AuthError()
  return match[1].split('.')
}

function decodeSegment(segment) {
  const bytes = Buffer.from(segment, 'base64url')
  if (bytes.toString('base64url') !== segment) throw new AuthError()
  return bytes
}

function parseObject(segment) {
  try {
    const source = utf8.decode(decodeSegment(segment))
    const value = JSON.parse(source)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      // Each member in validated JSON has one colon. Skip strings and nested values.
      let depth = 0
      let memberCount = 0
      for (const [token] of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
        if (token === '{' || token === '[') depth++
        if (token === '}' || token === ']') depth--
        if (token === ':' && depth === 1) memberCount++
      }
      if (memberCount === Object.keys(value).length) return value
    }
  } catch {
    // Decoder errors can contain portions of the input.
  }
  throw new AuthError()
}

async function requestJwks(url) {
  const response = await fetch(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new AuthUnavailableError()
  return response.json()
}

function importSigningKey(jwk) {
  if (jwk?.kty !== 'RSA' || (jwk.use !== undefined && jwk.use !== 'sig') ||
      (jwk.alg !== undefined && jwk.alg !== 'RS256') || typeof jwk.kid !== 'string' || !jwk.kid ||
      typeof jwk.n !== 'string' || typeof jwk.e !== 'string') return undefined

  try {
    const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })
    if (key.asymmetricKeyDetails?.modulusLength >= 2048) return key
  } catch {
    // An unusable JWK cannot authenticate a request.
  }
}

// now returns milliseconds since the Unix epoch. JWT NumericDates are in seconds.
function createVerifyBearer({ issuer, audience, jwksUrl, fetchJwks = requestJwks, now = Date.now,
  clockSkewSec = 30, maxLifetimeSec = 900 }) {
  let keys = new Map()
  let keysExpireAt = -Infinity
  let nextForcedRefresh = -Infinity
  let retryJwksAt = -Infinity
  let inFlight

  async function loadKeys() {
    try {
      const jwks = await fetchJwks(jwksUrl)
      if (!Array.isArray(jwks?.keys)) throw new AuthUnavailableError()
      const updated = new Map()
      for (const jwk of jwks.keys) {
        const key = importSigningKey(jwk)
        if (key) updated.set(jwk.kid, updated.has(jwk.kid) ? null : key)
      }
      keys = updated
      keysExpireAt = now() + JWKS_TTL_MS
      retryJwksAt = -Infinity
    } catch {
      retryJwksAt = now() + JWKS_FAILURE_BACKOFF_MS
      nextForcedRefresh = retryJwksAt
      throw new AuthUnavailableError()
    }
  }

  function refreshKeys(force = false) {
    const at = now()
    if (at < retryJwksAt) throw new AuthUnavailableError()
    if (inFlight) return inFlight
    if (force && at < nextForcedRefresh) return
    if (force) nextForcedRefresh = at + JWKS_REFRESH_COOLDOWN_MS
    inFlight = loadKeys().finally(() => { inFlight = undefined })
    return inFlight
  }

  async function findKey(kid) {
    const at = now()
    try {
      if (at >= keysExpireAt) await refreshKeys()
      if (!keys.has(kid)) await refreshKeys(true)
      const key = keys.get(kid)
      if (!key && now() < retryJwksAt) throw new AuthUnavailableError()
      return key
    } catch (error) {
      const key = keys.get(kid)
      if (key && now() < keysExpireAt + JWKS_STALE_IF_ERROR_MS) return key
      throw error
    }
  }

  return async function verifyBearer(headers, { resolveAccount, multiValueHeaders }) {
    const [protectedHeader, payload, signature] = bearerParts(headers, multiValueHeaders)
    const header = parseObject(protectedHeader)
    if (header.alg !== 'RS256' || (header.typ !== undefined && header.typ !== 'JWT' && header.typ !== 'at+jwt') ||
        typeof header.kid !== 'string' || !header.kid || FORBIDDEN_HEADERS.some(name => Object.hasOwn(header, name))) {
      throw new AuthError()
    }

    const signatureBytes = decodeSegment(signature)
    const key = await findKey(header.kid)
    if (!key || !verify('RSA-SHA256', Buffer.from(`${protectedHeader}.${payload}`, 'ascii'), key, signatureBytes)) {
      throw new AuthError()
    }

    const { iss, aud, exp, iat, nbf, sub, scope } = parseObject(payload)
    const at = now() / 1000
    const audienceMatches = typeof aud === 'string' ? aud === audience :
      Array.isArray(aud) && aud.every(value => typeof value === 'string') && aud.includes(audience)
    if (iss !== issuer || !audienceMatches || typeof sub !== 'string' || !sub.length || sub.length > 255 ||
        !Number.isFinite(exp) || !Number.isFinite(iat) || exp <= iat || exp - iat > maxLifetimeSec ||
        iat > at + clockSkewSec ||
        (nbf !== undefined && (!Number.isFinite(nbf) || nbf > exp || nbf > at + clockSkewSec))) {
      throw new AuthError()
    }
    if (exp <= at - clockSkewSec) throw new AuthError('token_expired')

    const scopes = new Set(typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [])

    let accountId
    try {
      accountId = await resolveAccount(sub)
    } catch {
      throw new AuthUnavailableError()
    }
    if (typeof accountId !== 'string' || !UUID.test(accountId)) throw new AuthUnavailableError()
    return { accountId, subject: sub, scopes: [...scopes], expiresAt: exp * 1000 }
  }
}

module.exports = { AuthError, AuthUnavailableError, createVerifyBearer }
