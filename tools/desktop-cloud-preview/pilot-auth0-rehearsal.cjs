'use strict'

const { pilotSetting } = require('../../netlify/lib/cloud-ai/pilot-config.cjs')
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto')
const { createServer } = require('node:http')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { once } = require('node:events')
const { issuer, audience, scope, readPilotJwks, createAuth0PilotVerifier } = require('../../netlify/lib/cloud-ai/pilot-auth.cjs')

const loopback = 'http://127.0.0.1:54322'
const callback = loopback + '/auth/callback'
const secret = () => randomBytes(32).toString('base64url')
const hash = value => createHash('sha256').update(value)
const matches = (expected, received) => typeof received === 'string' && received.length === expected.length &&
  timingSafeEqual(hash(expected).digest(), hash(received).digest())

async function complete({ clientId, code, verifier, nonce, subjects, keys, jose, policy, send }) {
  const response = await send(new URL('oauth/token', issuer), {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
      code, code_verifier: verifier, redirect_uri: callback }),
  })
  if (response.status !== 200 || !response.body) throw Error()
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 32768) throw Error()
    chunks.push(chunk)
  }
  const tokens = JSON.parse(Buffer.concat(chunks, size))
  if (tokens.refresh_token || tokens.token_type?.toLowerCase() !== 'bearer') throw Error()
  const { payload, protectedHeader } = await jose.jwtVerify(tokens.id_token, keys, {
    issuer, audience: clientId, algorithms: ['RS256'], requiredClaims: ['iss','aud','sub','iat','exp','nonce'],
  })
  if (!matches(nonce, payload.nonce) || !subjects.includes(payload.sub) ||
      ['jku','jwk','x5u'].some(field => field in protectedHeader) ||
      (payload.azp !== undefined && payload.azp !== clientId)) throw Error()
  const identity = await policy.authenticate(tokens.access_token)
  if (identity?.subject !== 'pilot_' + hash(issuer + '\0' + payload.sub).digest('hex')) throw Error()
}

async function rehearse({ clientId, subjects, connection, dependencyRoot }, send = fetch) {
  if (connection !== pilotSetting('auth0Connection') || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error()
  const packageFile = resolve(dependencyRoot ?? resolve(__dirname, '../../netlify/lib/cloud-ai'), 'package.json')
  const jose = await import(pathToFileURL(createRequire(packageFile).resolve('jose')).href)
  const jwks = await readPilotJwks(send)
  const policy = await createAuth0PilotVerifier({ clientId, subjects, jwks, jose })
  const keys = jose.createLocalJWKSet(jwks)
  const state = secret(), nonce = secret(), verifier = secret()
  const url = new URL('authorize', issuer)
  url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: callback,
    audience, scope: 'openid ' + scope, response_mode: 'query', connection, prompt: 'login', state, nonce,
    code_challenge_method: 'S256', code_challenge: hash(verifier).digest('base64url') }).toString()

  let started = false, consumed = false, settle
  const finished = new Promise(resolve => { settle = resolve })
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    const reply = (status, body = '', location) => res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff',
      ...(location && { location }),
    }).end(body)
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:54322' || !req.url?.startsWith('/') ||
        req.url.startsWith('//') || req.url.includes('\\') || req.url.length > 4096) { reply(404); return }
    const target = new URL(req.url, loopback)
    if (target.pathname === '/result' && !target.search) {
      reply(200, 'The login attempt ended. Check the local verifier for the redacted result.'); return
    }
    if (target.pathname === '/' && !target.search && !started) {
      started = true
      reply(302, '', url.href)
      return
    }
    if (target.pathname !== '/auth/callback' || !started || consumed ||
        target.searchParams.getAll('state').length !== 1 || !matches(state, target.searchParams.get('state'))) {
      reply(404); return
    }
    consumed = true
    let result = false
    try {
      const code = target.searchParams.get('code')
      if (target.searchParams.has('error') || target.searchParams.getAll('code').length !== 1 ||
          !/^[A-Za-z0-9._~-]{1,2048}$/.test(code ?? '')) throw Error()
      await complete({ clientId, code, verifier, nonce, subjects, keys, jose, policy, send })
      result = true
    } catch { /* Never write provider responses, callback URLs or credentials. */ }
    res.once('finish', () => settle(result))
    res.once('close', () => settle(result))
    reply(303, '', '/result')
  })
  await once(server.listen(54322, '127.0.0.1'), 'listening')
  const timer = setTimeout(() => settle(false), 180_000)
  try {
    console.log('Open http://127.0.0.1:54322/ in your browser and sign in only as the approved pilot account.')
    if (!await finished) throw Error()
    console.log('PASS genuine Auth0 authorization code, PKCE, state, nonce, verified pilot subject, API scope and permission.')
  } finally {
    clearTimeout(timer)
    // Leave the clean result URL briefly available after the redirect.
    if (consumed) await new Promise(resolve => setTimeout(resolve, 1000))
    server.close()
    server.closeAllConnections()
  }
}

if (require.main === module) Promise.resolve().then(() => rehearse(JSON.parse(readFileSync(0, 'utf8'))))
  .catch(() => { console.error('FAIL pilot Auth0 verification. Sensitive provider diagnostics were omitted.'); process.exitCode = 1 })

module.exports = { complete }
