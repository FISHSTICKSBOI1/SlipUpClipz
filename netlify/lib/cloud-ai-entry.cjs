'use strict'

const { AuthError, createVerifyBearer } = require('./auth/verify-bearer.cjs')

const INITIALIZATION_RETRY_INTERVAL_MS = 30_000
const RUNTIME_CONFIG_ERROR = 'cloud_ai_config_invalid'
const FUNCTION_PATH = '/.netlify/functions/cloud-ai'
const CLOUD_AI_PATH = '/cloud-ai'

function logRuntimeError(error, fallback) {
  const code = error?.code === RUNTIME_CONFIG_ERROR ? RUNTIME_CONFIG_ERROR : fallback
  if (code) console.error(code)
}

function errorResponse(statusCode = 503, error = 'cloud_unavailable') {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    body: JSON.stringify({ error }),
  }
}

function normalizeEventPath(event) {
  const { rawUrl } = event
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
  const { path } = event
  if (typeof path === 'string' && path.startsWith(FUNCTION_PATH)) {
    return { ...event, path: `${CLOUD_AI_PATH}${path.slice(FUNCTION_PATH.length)}` }
  }
  return event
}

function createCloudAiEntry({ env, createRuntime, fetchJwks, now = Date.now }) {
  let initialization
  let retryAt = -Infinity

  async function initialize() {
    let verifyBearer
    try {
      const issuer = env.AUTH0_ISSUER
      const audience = env.AUTH0_AUDIENCE
      if (typeof issuer !== 'string' || !/^https:\/\//i.test(issuer) || !issuer.endsWith('/') ||
          /[\s\\?#]/.test(issuer) || typeof audience !== 'string' || !audience.trim()) {
        throw new Error('cloud_ai_auth_config_invalid')
      }
      const url = new URL(issuer)
      if (url.username || url.password) throw new Error('cloud_ai_auth_config_invalid')
      verifyBearer = createVerifyBearer({ issuer, audience, jwksUrl: `${issuer}.well-known/jwks.json`, fetchJwks, now })
    } catch {
      console.error('cloud_ai_auth_config_invalid')
      return null
    }

    try {
      const runtime = await createRuntime(env)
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
    if (env?.CLOUD_AI_ENABLED !== 'true') return errorResponse()

    if (!initialization) {
      if (now() < retryAt) return errorResponse()
      initialization = initialize().then(entry => {
        if (!entry) {
          retryAt = now() + INITIALIZATION_RETRY_INTERVAL_MS
          initialization = undefined
        }
        return entry
      })
    }
    const entry = await initialization
    if (!entry) return errorResponse()

    const { runtime, verifyBearer } = entry
    let identity
    try {
      identity = await verifyBearer(event?.headers, {
        multiValueHeaders: event?.multiValueHeaders,
        async resolveAccount(subject) {
          try {
            return await runtime.resolveAccount(subject)
          } catch (error) {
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
      return await runtime.handleCloudAi(normalizeEventPath(event), { accountId, scopes })
    } catch (error) {
      logRuntimeError(error, 'cloud_ai_handler_unavailable')
      return errorResponse()
    }
  }
}

module.exports = { createCloudAiEntry }
