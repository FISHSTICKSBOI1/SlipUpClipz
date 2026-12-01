'use strict'

const { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { DEV_AUDIENCE, LOCAL_ISSUER, LOCAL_SUBJECT, isSubject } = require('./config.cjs')

const SCOPE = 'cloud-ai:generate'
const MAX_TTL = 900
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const decode = value => {
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error('unauthenticated')
  return bytes
}

function createLocalKey(path) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  writeFileSync(path, JSON.stringify({ issuer: LOCAL_ISSUER, privateKey: privateKey.export({ format: 'jwk' }) }),
    { mode: 0o600, flag: 'wx' })
  return publicKey
}

function mintToken(path, { subject = LOCAL_SUBJECT, ttl = MAX_TTL, now = Date.now } = {}) {
  if (!isSubject(subject) || !Number.isInteger(ttl) || ttl < 1 || ttl > MAX_TTL) throw new Error('invalid_mint_options')
  const bundle = JSON.parse(readFileSync(path, 'utf8'))
  if (bundle.issuer !== LOCAL_ISSUER || bundle.privateKey?.kty !== 'EC' || bundle.privateKey.crv !== 'P-256')
    throw new Error('invalid_local_key')
  const key = createPrivateKey({ key: bundle.privateKey, format: 'jwk' })
  const iat = Math.floor(now() / 1000)
  const input = `${encode({ alg: 'ES256', typ: 'JWT' })}.${encode({
    iss: LOCAL_ISSUER, aud: DEV_AUDIENCE, sub: subject, iat, nbf: iat, exp: iat + ttl, scope: SCOPE,
  })}`
  return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
}

function auth0Keys(path) {
  const { keys } = JSON.parse(readFileSync(path, 'utf8'))
  if (!Array.isArray(keys) || keys.length > 32) throw new Error('invalid_auth0_dev_jwks')
  const trusted = new Map()
  for (const jwk of keys) {
    if (jwk?.kty !== 'RSA' || (jwk.use && jwk.use !== 'sig') || (jwk.alg && jwk.alg !== 'RS256')) continue
    if (typeof jwk.kid !== 'string' || !jwk.kid || trusted.has(jwk.kid) || jwk.d !== undefined)
      throw new Error('invalid_auth0_dev_jwks')
    const key = createPublicKey({ key: jwk, format: 'jwk' })
    if (key.asymmetricKeyDetails.modulusLength < 2048) throw new Error('invalid_auth0_dev_jwks')
    trusted.set(jwk.kid, key)
  }
  if (!trusted.size) throw new Error('invalid_auth0_dev_jwks')
  return trusted
}

function createBearerVerifier({ publicKey, auth0, resolveAccount, now = Date.now }) {
  const jwks = auth0 && auth0Keys(auth0.jwks)
  function claims(header) {
    const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_.-]{1,4096})$/.exec(header)
    if (!match) throw new Error('unauthenticated')
    const segments = match[1].split('.')
    if (segments.length !== 3 || segments.some(segment => !segment)) throw new Error('unauthenticated')
    const [encodedHeader, encodedClaims, encodedSignature] = segments
    const metadata = JSON.parse(decode(encodedHeader))
    const payload = JSON.parse(decode(encodedClaims))
    if (!metadata || !payload || metadata.crit !== undefined) throw new Error('unauthenticated')
    const local = payload.iss === LOCAL_ISSUER && metadata.alg === 'ES256'
    const auth0Dev = auth0 && payload.iss === auth0.issuer && metadata.alg === 'RS256'
    const key = local ? { key: publicKey, dsaEncoding: 'ieee-p1363' } : auth0Dev && jwks.get(metadata.kid)
    const aud = local ? DEV_AUDIENCE : auth0?.audience
    if (!key || !(payload.aud === aud || (auth0Dev && Array.isArray(payload.aud) && payload.aud.includes(aud))) ||
        !verify('sha256', Buffer.from(`${encodedHeader}.${encodedClaims}`), key, decode(encodedSignature)))
      throw new Error('unauthenticated')
    const at = Math.floor(now() / 1000)
    const { iat, exp, nbf } = payload
    if (!isSubject(payload.sub) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
        iat > at || exp <= iat || exp - iat > MAX_TTL ||
        (nbf !== undefined && (!Number.isSafeInteger(nbf) || nbf > at || nbf >= exp))) throw new Error('unauthenticated')
    if (exp <= at) throw new Error('token_expired')
    return payload
  }
  return async function verifyBearer(header) {
    let payload
    try { payload = claims(header) }
    catch (error) { throw new Error(error.message === 'token_expired' ? 'token_expired' : 'unauthenticated') }
    return { accountId: await resolveAccount(payload.sub), subject: payload.sub,
      scopes: typeof payload.scope === 'string' ? payload.scope.split(/ +/) : [], expiresAt: payload.exp * 1000 }
  }
}

module.exports = { createLocalKey, createBearerVerifier, mintToken }
