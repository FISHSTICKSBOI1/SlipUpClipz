'use strict'
// Server tooling only. Loading configuration never opens a database connection.
const { readFileSync, statSync } = require('node:fs')
const path = require('node:path')
const { isIP } = require('node:net')
const { X509Certificate } = require('node:crypto')
const { inspect } = require('node:util')
const allowed = ['HOST', 'PORT', 'NAME', 'SCHEMA', 'USER', 'PASSWORD', 'TLS', 'CA_FILE']
class DatabaseConfigError extends Error {
  constructor(purpose, stage, category) {
    super('Cloud database configuration is invalid or unavailable; check the private configuration file.')
    this.purpose = purpose; this.stage = stage; this.category = category
  }
}
function error() { return new Error('Invalid private database configuration.') }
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
    Object.defineProperties(config, {
      toJSON: { value: () => '[private database configuration]' },
      [inspect.custom]: { value: () => '[private database configuration]' },
    })
    return Object.freeze(config)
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
}
