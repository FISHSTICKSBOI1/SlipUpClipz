'use strict'

const { parseArgs } = require('node:util')

const DEV_AUDIENCE = 'urn:slipupclipz:cloud-ai:dev'
const LOCAL_ISSUER = 'urn:slipupclipz:cloud-ai:local'
const LOCAL_SUBJECT = 'dev|desktop'
const isLoopback = host => host === '127.0.0.1' || host === '::1'
const urlHost = host => host === '::1' ? '[::1]' : host
const isSubject = subject => typeof subject === 'string' && subject.length >= 1 && subject.length <= 512 &&
  !/[\x00-\x1f\x7f]/.test(subject)
const isLocalPath = value => typeof value === 'string' && value.length > 0 && !/^[\\/]{2}/.test(value)

function devAuth0(issuer, audience, jwks, subject) {
  if ([issuer, audience, jwks, subject].every(value => value === undefined)) return null
  const tenant = /^https:\/\/([a-z0-9-]+)(?:\.(?:us|eu|au|jp|ca|uk))?\.auth0\.com\/$/.exec(issuer ?? '')?.[1]
  if (!tenant || !/^(?:dev-[a-z0-9-]+|[a-z0-9-]+-dev)$/.test(tenant) ||
      /(?:^|-)(?:prod|production)(?:-|$)/.test(tenant) || audience !== DEV_AUDIENCE || !isLocalPath(jwks) ||
      (subject !== undefined && !isSubject(subject))) throw new Error('auth0_dev_configuration_required')
  return { issuer, audience, jwks, subject }
}

function integer(value, min, max) {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max)
    throw new Error('invalid_dev_server_option')
  return Number(value)
}

function loadConfig(argv, env) {
  if (env.NODE_ENV === 'production' || env.CLOUD_AI_ENABLED === 'true') throw new Error('dev_server_forbidden')
  const { values } = parseArgs({ args: argv, options: {
    bind: { type: 'string', default: '127.0.0.1' },
    'db-host': { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    credits: { type: 'string', default: '10' },
    'delay-ms': { type: 'string', default: '350' },
    'fail-generation': { type: 'boolean' },
    'auth0-issuer': { type: 'string' }, 'auth0-audience': { type: 'string' },
    'auth0-jwks': { type: 'string' }, 'auth0-subject': { type: 'string' },
  } })
  if (!isLoopback(values.bind) || !isLoopback(values['db-host'])) throw new Error('numeric_loopback_required')
  // The tool creates its own cluster. Ambient endpoints are never selected.
  for (const name of ['CLOUD_AI_DATABASE_URL', 'CLOUD_AI_MIGRATION_DATABASE_URL', 'DATABASE_URL', 'PGHOST', 'PGHOSTADDR']) {
    const input = env[name]
    if (input === undefined) continue
    if (name.startsWith('PG') && isLoopback(input)) continue
    throw new Error('external_database_configuration_forbidden')
  }
  const auth0 = devAuth0(values['auth0-issuer'], values['auth0-audience'], values['auth0-jwks'], values['auth0-subject'])
  if (!isLocalPath(env.SLIPUP_CLOUD_TEST_PG_BIN)) throw new Error('postgres17_bin_required')
  const openssl = env.CLOUD_AI_TEST_OPENSSL || 'openssl'
  if (!isLocalPath(openssl)) throw new Error('local_openssl_required')
  return { bind: values.bind, dbHost: values['db-host'], port: integer(values.port, 0, 65535),
    credits: integer(values.credits, 1, 10000), delayMs: integer(values['delay-ms'], 0, 30000),
    failGeneration: values['fail-generation'] === true, auth0, bin: env.SLIPUP_CLOUD_TEST_PG_BIN,
    openssl }
}

module.exports = { DEV_AUDIENCE, LOCAL_ISSUER, LOCAL_SUBJECT, isSubject, isLoopback, urlHost, integer, loadConfig }
