'use strict'

const { error } = require('./protocol.cjs')

// Assumed until the SaladCloud IMDS probe confirms the JWT claim contract.
const ASSUMED_CONTRACT = Object.freeze({
  issuer: 'https://salad.com',
  audience: 'urn:slipupclipz:cloud-ai:pilot-enrollment',
  issuerClaim: 'iss',
  audienceClaim: 'aud',
  expirationClaim: 'exp',
  issuedAtClaim: 'iat',
  organizationClaim: 'organization_name',
  projectClaim: 'project_name',
  groupIdClaim: 'container_group_id',
  instanceIdClaim: 'machine_id',
})

const denied = () => error('pilot_enrollment_denied')
const forbiddenHeaders = ['jku', 'jwk', 'x5u', 'crit']

function createSaladIdentityVerifier({ jwks, jose, expected, now = Date.now }) {
  const contract = ASSUMED_CONTRACT
  const binding = [
    [contract.organizationClaim, expected?.organization],
    [contract.projectClaim, expected?.project],
    [contract.groupIdClaim, expected?.groupId],
    [contract.instanceIdClaim, expected?.instanceId],
  ]

  return async token => {
    try {
      const at = now()
      const currentDate = new Date(at)
      if (!Number.isSafeInteger(at) || !Number.isFinite(currentDate.getTime()) || !Array.isArray(jwks?.keys) ||
          !binding.every(([, value]) => typeof value === 'string' && value.length > 0)) throw denied()

      const header = jose.decodeProtectedHeader(token)
      if (header.alg !== 'ES256' || typeof header.kid !== 'string' || header.kid.length === 0 ||
          forbiddenHeaders.some(name => Object.hasOwn(header, name))) throw denied()

      // ES256-compatible keys first (the same kid may label keys of other types), then require one.
      const matchingKeys = jwks.keys.filter(key => key?.kty === 'EC' && key.crv === 'P-256' &&
        (key.alg === undefined || key.alg === 'ES256') && (key.use === undefined || key.use === 'sig') &&
        key.kid === header.kid)
      const [key] = matchingKeys
      if (matchingKeys.length !== 1 || Object.hasOwn(key, 'd')) throw denied()

      const { payload } = await jose.jwtVerify(token, jose.createLocalJWKSet({ keys: [key] }), {
        algorithms: ['ES256'],
        issuer: contract.issuer,
        audience: contract.audience,
        requiredClaims: [contract.issuerClaim, contract.audienceClaim, contract.expirationClaim,
          contract.issuedAtClaim, ...binding.map(([claim]) => claim)],
        clockTolerance: 0,
        currentDate,
      })

      const issuedAt = payload[contract.issuedAtClaim]
      const expiration = payload[contract.expirationClaim]
      const expiresAt = expiration * 1000
      if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiration) ||
          !Number.isSafeInteger(expiresAt) || issuedAt > Math.floor(at / 1000) ||
          expiresAt <= at || expiration <= issuedAt || expiration - issuedAt > 15 * 60 ||
          !binding.every(([claim, value]) => payload[claim] === value)) throw denied()

      return Object.freeze({
        groupId: payload[contract.groupIdClaim],
        instanceId: payload[contract.instanceIdClaim],
        expiresAt,
      })
    } catch {
      throw denied()
    }
  }
}

module.exports = { createSaladIdentityVerifier }
