const { test } = require('node:test')
const assert = require('node:assert/strict')
const { loadMigrationDatabaseConfig, loadRuntimeDatabaseConfig } = require('../../netlify/lib/cloud-ai/database-config.cjs')
const base = 'CLOUD_AI_DB_HOST=127.0.0.1\nCLOUD_AI_DB_PORT=5432\nCLOUD_AI_DB_NAME=slipupclipz_cloud_ai\nCLOUD_AI_DB_SCHEMA=cloud_ai\nCLOUD_AI_DB_USER=cloud_ai_app\nCLOUD_AI_DB_PASSWORD=test-only-secret\nCLOUD_AI_DB_TLS=loopback-only'
const load = (raw, loader = loadRuntimeDatabaseConfig) => loader({ localAppData: process.cwd(), readFile: () => raw })
test('metadata preflight never opens credentials and distinguishes missing/access errors', () => {
  const { inspectPrivateConfigFiles } = require('../../netlify/lib/cloud-ai/database-config.cjs')
  const seen = []
  const statuses = inspectPrivateConfigFiles({ localAppData: process.cwd(), statFile(file) {
    seen.push(file)
    if (file.endsWith('migration.env')) return { isFile: () => true }
    throw Object.assign(new Error('private filesystem details'), { code: 'ENOENT' })
  } })
  assert.deepEqual(statuses.map(s => s.category), ['file_exists', 'missing'])
  assert.equal(JSON.stringify(statuses).includes(process.cwd()), false)
  assert.equal(seen.length, 2)
  assert.ok(inspectPrivateConfigFiles({ localAppData: process.cwd(), statFile() {
    throw Object.assign(new Error('secret'), { code: 'EACCES' })
  } }).every(s => s.category === 'access_denied'))
})
test('loader errors identify safe stages without contents or paths', () => {
  assert.throws(() => loadRuntimeDatabaseConfig({ localAppData: process.cwd(), readFile() {
    throw Object.assign(new Error('private password and path'), { code: 'ENOENT' })
  } }), e => e.purpose === 'runtime' && e.stage === 'config_read' && e.category === 'missing' &&
    !JSON.stringify(e).includes('password') && !e.cause)
  assert.throws(() => load(base + '\nUNEXPECTED=secret'), e => e.stage === 'config_parse')
  assert.throws(() => load(base.replace('cloud_ai_app', 'postgres')), e => e.stage === 'connection_parameters')
})
test('remote TLS requires an explicit CA and certificate verification', () => {
  const caPath = require('node:path').join(process.cwd(), 'test-ca.pem')
  const raw = base.replace('127.0.0.1', 'db.example.test').replace('loopback-only', 'verify-full') + '\nCLOUD_AI_DB_CA_FILE=' + caPath
  const c = loadRuntimeDatabaseConfig({ localAppData: process.cwd(), readFile: file => file === caPath ? require('node:tls').rootCertificates[0] : raw })
  assert.equal(c.ssl.rejectUnauthorized, true)
  assert.throws(() => load(base.replace('loopback-only', 'verify-full')))
})
test('separate loaders enforce role, fixed database and bounded options offline', () => {
  const c = load(base)
  assert.equal(c.user, 'cloud_ai_app'); assert.equal(c.ssl, false)
  assert.equal(c.options, '-c search_path=pg_catalog -c lock_timeout=3000'); assert.equal(c.lock_timeout, 3000)
  assert.throws(() => load(base, loadMigrationDatabaseConfig))
  assert.equal(load(base.replace('cloud_ai_app', 'cloud_ai_migrator'), loadMigrationDatabaseConfig).user, 'cloud_ai_migrator')
})

test('Windows BOM, literal special password characters and IPv6 loopback are accepted', () => {
  const raw = '\uFEFF' + base.replace('test-only-secret', 'literal<with=#"spaces allowed').replace('127.0.0.1', '::1')
  const c = load(raw)
  assert.equal(c.password, 'literal<with=#"spaces allowed')
  assert.equal(c.ssl, false)
  assert.equal(JSON.stringify(c).includes('literal'), false)
  assert.equal(require('node:util').inspect(c).includes('literal'), false)
})

test('malformed hosts and malformed certificate files fail closed', () => {
  for (const host of ['bad..host', '-host', 'host-', '999.0.0.1', 'host/path', 'host:5432']) {
    assert.throws(() => load(base.replace('127.0.0.1', host)))
  }
  const caPath = require('node:path').join(process.cwd(), 'test-ca.pem')
  const raw = base.replace('loopback-only', 'verify-full') + '\nCLOUD_AI_DB_CA_FILE=' + caPath
  assert.throws(() => loadRuntimeDatabaseConfig({ localAppData: process.cwd(), readFile: file =>
    file === caPath ? '-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----' : raw }))
})

test('driver receives explicit credentials and startup timeout options without ambient PG fallbacks', () => {
  const { Client } = require('../../netlify/lib/cloud-ai/node_modules/pg')
  const c = new Client(load(base)) // Constructor only: no socket/connect.
  assert.equal(c.connectionParameters.password, 'test-only-secret')
  assert.equal(c.connectionParameters.database, 'slipupclipz_cloud_ai')
  assert.equal(c.connectionParameters.options, '-c search_path=pg_catalog -c lock_timeout=3000')
  assert.equal(c.connectionParameters.statement_timeout, 10000)
  assert.equal(c.connectionParameters.idle_in_transaction_session_timeout, 10000)
  assert.equal(c.connectionParameters.ssl, false)
})
test('invalid values and diagnostics never disclose credentials', () => {
  for (const raw of [base.replace('5432', '0'), base.replace('5432', '65536'), base.replace('127.0.0.1', 'remote.example'),
    base.replace('cloud_ai_app', 'postgres'), base.replace('slipupclipz_cloud_ai', 'production'), base.replace('SCHEMA=cloud_ai', 'SCHEMA=public'),
    base.replace('loopback-only', 'require'), base + '\nCLOUD_AI_DB_PORT=5432', base + '\nUNKNOWN=secret']) {
    assert.throws(() => load(raw), e => !e.message.includes('test-only-secret'))
  }
  assert.throws(() => loadRuntimeDatabaseConfig({ localAppData: process.cwd(), readFile() { throw new Error(base) } }),
    e => !e.message.includes('PASSWORD') && !e.cause)
})
