'use strict'

const { pilotSetting } = require('./pilot-config.cjs')
const { createHash } = require('node:crypto')
const pilotIssuer = () => 'https://' + pilotSetting('auth0Tenant') + '/'
const scope = 'cloud-ai:generate'
const subjectPattern = /^auth0\|[a-zA-Z0-9_-]{1,240}$/
const accountId = (issuer, subject) => 'pilot_' + createHash('sha256').update(issuer + '\0' + subject).digest('hex')
const authenticators = new WeakMap()

async function readPilotJwks(send = fetch) {
  const res = await send(new URL('.well-known/jwks.json', pilotIssuer()), {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 200 || !res.body) throw Error('pilot_auth_keys_unavailable')
  let length = 0
  const chunks = []
  for await (const chunk of res.body) {
    length += chunk.length
    if (length > 32768) throw Error('pilot_auth_keys_unavailable')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
}

async function createAuth0PilotVerifier({ clientId, subjects, jwks, jose, now = Date.now }) {
  if (!/^[A-Za-z0-9]{20,128}$/.test(clientId ?? '') || !Array.isArray(subjects) ||
      subjects.length < 1 || subjects.length > 2 || new Set(subjects).size !== subjects.length ||
      subjects.some(subject => !subjectPattern.test(subject)) || !Array.isArray(jwks?.keys) ||
      !jwks.keys.length || jwks.keys.length > 8 ||
      jwks.keys.some(k => !k || typeof k.kid !== 'string' || !k.kid || k.kty !== 'RSA' ||
        ['d','p','q','dp','dq','qi','oth','k'].some(field => field in k)) ||
      new Set(jwks.keys.map(key => key.kid)).size !== jwks.keys.length) throw Error('pilot_auth_configuration')
  const issuer = pilotIssuer()
  const audience = pilotSetting('auth0Audience')
  const { jwtVerify, createLocalJWKSet } = jose ?? await import('jose')
  const keys = createLocalJWKSet(structuredClone(jwks))
  const accounts = new Map(subjects.map(subject => [subject, accountId(issuer, subject)]))
  const policy = Object.freeze({ accounts: Object.freeze([...accounts.values()]),
    async authenticate(token) {
      try {
        if (typeof token !== 'string' || token.length > 4096) return null
        const at = now()
        if (!Number.isSafeInteger(at) || at < 0) return null
        const { payload, protectedHeader } = await jwtVerify(token, keys, {
          issuer, audience, algorithms: ['RS256'], requiredClaims: ['iss','sub','aud','iat','exp'],
          clockTolerance: 0, currentDate: new Date(at),
        })
        const account = accounts.get(payload.sub)
        if (!account || !['JWT','at+jwt'].includes(protectedHeader.typ) ||
            ['jku','jwk','x5u'].some(field => field in protectedHeader) ||
            payload.azp !== clientId || (payload.client_id !== undefined && payload.client_id !== clientId) ||
            payload.gty === 'client-credentials' || typeof payload.scope !== 'string' ||
            !payload.scope.split(' ').includes(scope) || !Array.isArray(payload.permissions) ||
            !payload.permissions.includes(scope) || !Number.isSafeInteger(payload.iat) ||
            !Number.isSafeInteger(payload.exp) || payload.iat * 1000 > at ||
            payload.exp <= payload.iat || payload.exp - payload.iat > 900) return null
        return { subject: account, expiresAt: payload.exp * 1000, cloudAllowed: true }
      } catch {
        return null
      }
    },
  })
  authenticators.set(policy.authenticate, policy.accounts)
  return policy
}

module.exports = { createAuth0PilotVerifier, readPilotJwks, get issuer() { return pilotIssuer() },
  get audience() { return pilotSetting('auth0Audience') }, scope,
  pilotAccountsFor: authenticate => authenticators.get(authenticate) }
