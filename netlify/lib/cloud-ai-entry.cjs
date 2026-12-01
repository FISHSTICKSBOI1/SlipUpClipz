'use strict'

const { AuthError, createVerifyBearer } = require('./auth/verify-bearer.cjs')
const { contextAllowsCloudAi, runtimeConfigIsValid, safeLog } = require('./auth/cloud-ai-policy.cjs')

const INITIALIZATION_RETRY_INTERVAL_MS = 30_000
const RUNTIME_CONFIG_ERROR = 'cloud_ai_config_invalid'
const FUNCTION_PATH = '/.netlify/functions/cloud-ai'
const CLOUD_AI_PATH = '/cloud-ai'

function logRuntimeError(error, fallback) {
  const code = error?.code === RUNTIME_CONFIG_ERROR ? RUNTIME_CONFIG_ERROR : fallback
  safeLog(code)
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify(body),
  }
}

function errorResponse(statusCode = 503, error = 'cloud_unavailable') {
  return jsonResponse(statusCode, { error })
}

function originAllowed(event, configuredOrigins) {
  const values = headers => Object.keys(headers ?? {})
    .filter(name => name.toLowerCase() === 'origin').map(name => headers[name])
  const origins = values(event?.headers)
  const multi = values(event?.multiValueHeaders)
  if (!origins.length && !multi.length) return true
  if (origins.length > 1 || multi.length > 1) return false
  if (multi.length && (!Array.isArray(multi[0]) || multi[0].length !== 1 ||
    (origins.length && multi[0][0] !== origins[0]))) return false

  const origin = origins.length ? origins[0] : multi[0][0]
  if (typeof origin !== 'string' || !origin.startsWith('https://')) return false
  try {
    if (new URL(origin).origin !== origin) return false
  } catch {
    return false
  }
  return typeof configuredOrigins === 'string' &&
    configuredOrigins.split(',').some(value => value.trim() === origin)
}

function withoutCors(response) {
  for (const field of ['headers', 'multiValueHeaders']) {
    const headers = Object.entries(response?.[field] ?? {})
    const filtered = headers.filter(([name]) => !/^access-control-/i.test(name))
    if (filtered.length !== headers.length) response = { ...response, [field]: Object.fromEntries(filtered) }
  }
  return response
}

function normalizeEventPath(event) {
  const { rawUrl } = event ?? {}
  let pathname
  if (typeof rawUrl === 'string') {
    try {
      pathname = new URL(rawUrl).pathname
    } catch {
      // A malformed raw URL falls back to the function path.
    }
  }
  if (pathname === CLOUD_AI_PATH || pathname?.startsWith(`${CLOUD_AI_PATH}/`)) {
    return { ...event, path: pathname }
  }
  const { path } = event ?? {}
  if (typeof path === 'string' && path.startsWith(FUNCTION_PATH)) {
    return { ...event, path: `${CLOUD_AI_PATH}${path.slice(FUNCTION_PATH.length)}` }
  }
  return event
}

function createCloudAiEntry({ env, loadRuntime, createRuntime, fetchJwks, now = Date.now }) {
  let initialization
  let retryAt = -Infinity

  function resetInitialization() {
    retryAt = now() + INITIALIZATION_RETRY_INTERVAL_MS
    initialization = undefined
  }

  async function initialize() {
    if (env.CONTEXT === 'production' && (!env.CLOUD_AI_DATABASE_URL || !env.CLOUD_AI_MEDIA_KEY)) {
      safeLog(RUNTIME_CONFIG_ERROR)
      return null
    }
    let verifyBearer
    try {
      const issuer = env.AUTH0_ISSUER
      const audience = env.AUTH0_AUDIENCE
      if (typeof issuer !== 'string' || !/^https:\/\/[^/@]+\//i.test(issuer) || !issuer.endsWith('/') ||
          /[\s\\?#]/.test(issuer) || typeof audience !== 'string' || !audience.trim()) {
        throw new Error('cloud_ai_auth_config_invalid')
      }
      const url = new URL(issuer)
      if (url.username || url.password) throw new Error('cloud_ai_auth_config_invalid')
      verifyBearer = createVerifyBearer({ issuer, audience, jwksUrl: `${issuer}.well-known/jwks.json`, fetchJwks, now })
    } catch {
      safeLog('cloud_ai_auth_config_invalid')
      return null
    }

    try {
      const runtimeModule = loadRuntime()
      if (!runtimeConfigIsValid(runtimeModule, env)) return null
      const runtime = await createRuntime(env, runtimeModule)
      if (typeof runtime?.handleCloudAi !== 'function' || typeof runtime.resolveAccount !== 'function') {
        throw new Error('cloud_ai_runtime_unavailable')
      }
      return { runtime, verifyBearer }
    } catch (error) {
      logRuntimeError(error, 'cloud_ai_runtime_unavailable')
      return null
    }
  }

  return async function handler(event) {
    const enabled = env?.CLOUD_AI_ENABLED === 'true' && contextAllowsCloudAi(env)
    const isGet = event?.httpMethod === 'GET'
    const normalized = isGet ? normalizeEventPath(event) : event
    const health = isGet && normalized.path === '/cloud-ai/health'
    const unavailable = () => health ? jsonResponse(503, { status: 'unavailable' }) : errorResponse()
    if (!enabled) return unavailable()
    if (event?.httpMethod === 'OPTIONS' || !originAllowed(event, env.CLOUD_AI_ALLOWED_ORIGINS)) {
      return errorResponse(403, 'cloud_access_denied')
    }

    if (!initialization) {
      if (now() < retryAt) return unavailable()
      initialization = initialize().then(entry => {
        if (!entry) resetInitialization()
        return entry
      })
    }
    const currentInitialization = initialization
    const entry = await currentInitialization
    if (!entry) return unavailable()
    if (health) return jsonResponse(200, { status: 'ok' })

    function noteConfigError(error) {
      if (error?.code === RUNTIME_CONFIG_ERROR && initialization === currentInitialization) resetInitialization()
    }

    const { runtime, verifyBearer } = entry
    let identity
    try {
      identity = await verifyBearer(event?.headers, {
        multiValueHeaders: event?.multiValueHeaders,
        async resolveAccount(subject) {
          try {
            return await runtime.resolveAccount(subject)
          } catch (error) {
            noteConfigError(error)
            logRuntimeError(error)
            throw error
          }
        },
      })
    } catch (error) {
      if (error instanceof AuthError) return errorResponse(error.status, error.code)
      return errorResponse()
    }
    const { accountId, scopes } = identity
    try {
      return withoutCors(await runtime.handleCloudAi(isGet ? normalized : normalizeEventPath(event), { accountId, scopes }))
    } catch (error) {
      noteConfigError(error)
      logRuntimeError(error, 'cloud_ai_handler_unavailable')
      return errorResponse()
    }
  }
}

module.exports = { createCloudAiEntry }
