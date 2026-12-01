'use strict'
// Server tooling only. Loading configuration never opens a database connection.
const { readFileSync, statSync } = require('node:fs')
const path = require('node:path')
const { isIP } = require('node:net')
const { X509Certificate } = require('node:crypto')
const { inspect } = require('node:util')
const { checkServerIdentity } = require('node:tls')
const { Client } = require('pg')
const allowed = ['HOST', 'PORT', 'NAME', 'SCHEMA', 'USER', 'PASSWORD', 'TLS', 'CA_FILE']
class DatabaseConfigError extends Error {
  constructor(purpose, stage, category) {
    super('Cloud database configuration is invalid or unavailable; check the private configuration file.')
    this.purpose = purpose; this.stage = stage; this.category = category
  }
}
function error() { return new Error('Invalid private database configuration.') }
function privateConfig(config) {
  Object.defineProperties(config, {
    toJSON: { value: () => '[private database configuration]' },
    [inspect.custom]: { value: () => '[private database configuration]' },
  })
  return Object.freeze(config)
}

const numericLoopback = host => host === '127.0.0.1' || host === '::1'
function validHost(host) {
  return typeof host === 'string' && host.length <= 253 && (isIP(host) ||
    (!/^[\d.]+$/.test(host) && host.split('.').every(label =>
      /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label))))
}
function validCA(ca) {
  if (typeof ca !== 'string') throw error()
  const certs = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
  if (!certs?.length) throw error()
  for (const cert of certs) new X509Certificate(cert)
  return ca
}
const runtimeLimits = Object.freeze({
  max: [8, 1, 32],
  idleTimeoutMillis: [10000, 1000, 60000],
  maxLifetimeSeconds: [300, 30, 3600],
  connectionTimeoutMillis: [5000, 100, 30000],
  statement_timeout: [10000, 100, 60000],
  lock_timeout: [3000, 50, 30000],
  idle_in_transaction_session_timeout: [10000, 100, 60000],
})
const limitEnv = {
  max: 'POOL_MAX', idleTimeoutMillis: 'POOL_IDLE_MS', maxLifetimeSeconds: 'POOL_LIFETIME_SECONDS',
  connectionTimeoutMillis: 'CONNECT_MS', statement_timeout: 'STATEMENT_MS', lock_timeout: 'LOCK_MS',
  idle_in_transaction_session_timeout: 'IDLE_TRANSACTION_MS',
}
function transactionSettings(config) {
  const settings = {}
  for (const key of ['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout']) {
    const [fallback, min, max] = runtimeLimits[key]
    const value = config.transactionSettings?.[key] ?? config[key] ?? fallback
    if (!Number.isInteger(value) || value < min || value > max) throw error()
    settings[key] = value
  }
  if (settings.lock_timeout > settings.statement_timeout) throw error()
  return Object.freeze(settings)
}
class PooledRuntimeClient extends Client {
  getStartupConf() {
    const startup = super.getStartupConf()
    // pg also sources options and replication from ambient PG variables.
    for (const name of ['options', 'replication', 'statement_timeout', 'lock_timeout',
      'idle_in_transaction_session_timeout']) delete startup[name]
    return startup
  }
}
function connectionConfig(config, purpose, legacyLoopback = false) {
  const user = purpose === 'migration' ? 'cloud_ai_migrator' : 'cloud_ai_app'
  const { host, port = 5432, database, password, ssl } = config
  const loopback = numericLoopback(host) || (legacyLoopback && host === 'localhost')
  const passwordRequired = !legacyLoopback || !loopback
  if (config.user !== user || database !== 'slipupclipz_cloud_ai' || !validHost(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || config.connectionString !== undefined ||
      (passwordRequired && !password) ||
      (password !== undefined && (typeof password !== 'string' || /[\x00-\x1f\x7f]/.test(password)))) throw error()
  let verifiedSSL
  if (loopback && (ssl === false || (legacyLoopback && ssl === undefined))) verifiedSSL = false
  else if (ssl?.rejectUnauthorized === true &&
      Object.keys(ssl).every(key => ['rejectUnauthorized', 'ca', 'checkServerIdentity', 'minVersion'].includes(key))) {
    verifiedSSL = Object.freeze({ rejectUnauthorized: true, minVersion: 'TLSv1.2',
      ...(ssl.ca !== undefined && { ca: validCA(ssl.ca) }),
      checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
    })
  } else throw new Error('database_tls_required')
  const limits = {}
  for (const [key, [fallback, min, max]] of Object.entries(runtimeLimits)) {
    const value = config.transactionSettings?.[key] ?? config[key] ?? fallback
    if (!Number.isInteger(value) || value < min || value > max) throw error()
    limits[key] = value
  }
  const settings = transactionSettings(limits)
  for (const key of Object.keys(settings)) delete limits[key]
  return privateConfig({ host, port, database, user, password, ssl: verifiedSSL,
    ...limits, application_name: `cloud_ai_${purpose}`, client_encoding: 'UTF8', sslnegotiation: 'postgres',
    ...(purpose === 'runtime' ? { transactionSettings: settings, Client: PooledRuntimeClient }
      : { ...settings, options: '-c search_path=pg_catalog', replication: 'false' }),
  })
}

function productionDatabaseConfig(purpose, env, readFile) {
  if (!['migration', 'runtime'].includes(purpose)) throw error()
  const raw = env[purpose === 'migration' ? 'CLOUD_AI_MIGRATION_DATABASE_URL' : 'CLOUD_AI_DATABASE_URL']
  let category = 'database_url_invalid'
  try {
    // Parse the URL here. Passing it to pg would let URL options override TLS and session settings.
    if (typeof raw !== 'string' || !/^postgres(?:ql)?:\/\//.test(raw) || /[\s?#]/.test(raw)) throw error()
    const url = new URL(raw)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const identity = { host, port: url.port ? Number(url.port) : 5432,
      database: url.pathname.slice(1), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) }
    category = 'database_tls_invalid'
    const caFile = env.CLOUD_AI_DB_CA_FILE
    const tls = env.CLOUD_AI_DB_TLS ?? 'verify-full'
    if (!['verify-full', 'loopback-only'].includes(tls) || (caFile !== undefined &&
        (tls !== 'verify-full' || typeof caFile !== 'string' || !path.isAbsolute(caFile) || caFile.includes('\0')))) throw error()
    const ssl = tls === 'loopback-only' ? false : { rejectUnauthorized: true,
      ...(caFile !== undefined && readFile && { ca: readFile(caFile, 'utf8') }) }
    category = 'database_limits_invalid'
    const limits = purpose === 'migration'
      ? { statement_timeout: 60000, lock_timeout: 15000, idle_in_transaction_session_timeout: 30000 }
      : {}
    if (purpose === 'runtime') for (const [key, name] of Object.entries(limitEnv)) {
      const value = env[`CLOUD_AI_DB_${name}`]
      if (value === undefined) continue
      const [, min, max] = runtimeLimits[key]
      if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) throw error()
      const number = Number(value)
      if (number < min || number > max) throw error()
      limits[key] = number
    }
    transactionSettings(limits)
    category = 'database_url_invalid'
    return connectionConfig({ ...identity, ssl, ...limits }, purpose)
  } catch (failure) {
    if (failure.message === 'database_tls_required') throw new Error('database_tls_required')
    throw new DatabaseConfigError(purpose, 'production_config', category)
  }
}

function loadProductionDatabaseConfig(purpose, { env = process.env, readFile = readFileSync } = {}) {
  return productionDatabaseConfig(purpose, env, readFile)
}

function runtimeDatabaseConfigError(env) {
  if (env.CLOUD_AI_DATABASE_URL === undefined || env.CLOUD_AI_DATABASE_URL === '') return 'database_url_required'
  try {
    productionDatabaseConfig('runtime', env)
  } catch (failure) {
    return failure.message === 'database_tls_required' ? 'database_tls_invalid' : failure.category
  }
}
function inspectPrivateConfigFiles({ localAppData = process.env.LOCALAPPDATA, statFile = statSync } = {}) {
  const validDirectory = typeof localAppData === 'string' && path.isAbsolute(localAppData)
  return ['migration', 'runtime'].map(purpose => {
    let category = 'invalid_directory'
    if (validDirectory) {
      try {
        category = statFile(path.join(localAppData, 'SlipUpClipz', 'cloud-ai', `${purpose}.env`)).isFile()
          ? 'file_exists' : 'not_a_file'
      } catch (failure) {
        category = failure.code === 'ENOENT' ? 'missing' : ['EACCES', 'EPERM'].includes(failure.code)
          ? 'access_denied' : 'metadata_error'
      }
    }
    return { purpose, stage: 'file_metadata', category }
  })
}
function load(kind, { localAppData = process.env.LOCALAPPDATA, readFile = readFileSync } = {}) {
  let stage = 'config_directory'
  try {
    if (!localAppData || !path.isAbsolute(localAppData)) throw error()
    stage = 'config_read'
    const raw = readFile(path.join(localAppData, 'SlipUpClipz', 'cloud-ai', `${kind}.env`), 'utf8').replace(/^\uFEFF/, '')
    stage = 'config_parse'
    const values = Object.create(null)
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue
      const match = /^CLOUD_AI_DB_([A-Z_]+)=(.*)$/.exec(line)
      if (!match || !allowed.includes(match[1]) || Object.hasOwn(values, match[1])) throw error()
      values[match[1]] = match[2]
    }
    const role = kind === 'migration' ? 'cloud_ai_migrator' : 'cloud_ai_app'
    stage = 'connection_parameters'
    if (values.USER !== role || values.NAME !== 'slipupclipz_cloud_ai' || values.SCHEMA !== 'cloud_ai' ||
      !values.PASSWORD || /[\x00-\x1f\x7f]/.test(values.PASSWORD) || values.PASSWORD === '<private password>' ||
      !/^[1-9][0-9]{0,4}$/.test(values.PORT) || Number(values.PORT) > 65535 ||
      !values.HOST || values.HOST.length > 253) throw error()
    const ip = isIP(values.HOST)
    if (!ip && (/^[\d.]+$/.test(values.HOST) || !values.HOST.split('.').every(label =>
      /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)))) throw error()
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(values.HOST)
    stage = 'tls_configuration'
    let ssl
    if (values.TLS === 'loopback-only' && loopback && !values.CA_FILE) ssl = false
    else if (values.TLS === 'verify-full' && values.CA_FILE && path.isAbsolute(values.CA_FILE)) {
      const ca = readFile(values.CA_FILE, 'utf8')
      const certs = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
      if (!certs?.length || certs.some(cert => !new X509Certificate(cert))) throw error()
      ssl = { rejectUnauthorized: true, ca }
    } else throw error()
    // No URL, ambient PG*/DATABASE_URL fallback, or global process.env mutation.
    const config = { host: values.HOST, port: Number(values.PORT), database: values.NAME,
      user: role, password: values.PASSWORD, ssl, application_name: `cloud_ai_${kind}`,
      connectionTimeoutMillis: 5000, query_timeout: 15000, statement_timeout: 10000,
      lock_timeout: 3000, idle_in_transaction_session_timeout: 10000,
      options: '-c search_path=pg_catalog -c lock_timeout=3000',
      client_encoding: 'UTF8', sslnegotiation: 'postgres',
    }
    // Protect common accidental diagnostics while retaining ordinary driver fields.
    return privateConfig(config)
  } catch (failure) {
    const category = stage === 'config_read' && failure.code === 'ENOENT' ? 'missing'
      : ['EACCES', 'EPERM'].includes(failure.code) ? 'access_denied' : 'invalid_or_unavailable'
    throw new DatabaseConfigError(kind, stage, category)
  } // Never retain raw file contents, driver details, paths or causes.
}
module.exports = {
  DatabaseConfigError,
  inspectPrivateConfigFiles,
  loadMigrationDatabaseConfig: options => load('migration', options),
  loadRuntimeDatabaseConfig: options => load('runtime', options),
  loadProductionDatabaseConfig,
  runtimeDatabaseConfigError,
  runtimeConnectionConfig: config => connectionConfig(config, 'runtime', true),
  transactionSettings,
}
