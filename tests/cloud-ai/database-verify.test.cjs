const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { verifyBoth, QUERY, CHECKS } = require('../../netlify/lib/cloud-ai/database-verify.cjs')
const configs = ['cloud_ai_migrator', 'cloud_ai_app'].map(user => ({ user, password: 'secret-DO-NOT-LOG',
  options: '-c search_path=pg_catalog -c lock_timeout=3000', connectionTimeoutMillis: 10, query_timeout: 10 }))
const loaders = { loadMigration: () => configs[0], loadRuntime: () => configs[1] }
function mock(overrides = {}) {
  const seen = []
  class Client extends EventEmitter {
    constructor(config) { super(); this.config = config; seen.push(this); this.connection = { stream: { destroy: () => { this.destroyed = true } } } }
    async connect() {}
    async query(query) { this.querySent = query; return { rows: [Object.fromEntries(CHECKS.map(k => [k, true]))] } }
    async end() { this.closed = true }
  }
  Object.assign(Client.prototype, overrides)
  return { Client, seen }
}
test('verifies independent logins using only one fixed catalog SELECT each', async () => {
  const { Client, seen } = mock()
  const results = await verifyBoth({ Client, ...loaders })
  assert.equal(results.length, 2)
  for (let i = 0; i < 2; i++) {
    assert.equal(results[i].completed, true)
    assert.ok(Object.values(results[i].checks).every(Boolean))
    assert.equal(seen[i].config.user, configs[i].user)
    assert.match(seen[i].config.options, /default_transaction_read_only=on/)
    assert.equal(seen[i].querySent.text, QUERY)
    assert.deepEqual(seen[i].querySent.values, [configs[i].user])
    assert.equal(seen[i].closed, true)
  }
  assert.match(QUERY, /^SELECT\s/)
  assert.equal(QUERY.includes(';'), false)
  assert.equal(/\b(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(QUERY.replace(/'[^']*'/g, '')), false)
  assert.equal(JSON.stringify(results).includes('secret-DO-NOT-LOG'), false)
})
test('validates both private files before any connect and forbids runtime role substitution', async () => {
  const { Client, seen } = mock()
  await assert.rejects(verifyBoth({ Client, ...loaders, loadRuntime: () => { throw new Error('private config unavailable') } }))
  await assert.rejects(verifyBoth({ Client, ...loaders, loadRuntime: () => configs[0] }))
  assert.equal(seen.length, 0)
})
test('driver errors are redacted and do not prevent checking the other role', async () => {
  const { Client, seen } = mock({ async connect() { throw new Error('postgres://admin:secret-DO-NOT-LOG@host') } })
  const result = await verifyBoth({ Client, ...loaders })
  assert.equal(seen.length, 2)
  assert.ok(seen.every(c => c.closed))
  assert.ok(result.every(r => !r.completed && !r.connected))
  assert.equal(JSON.stringify(result).includes('secret-DO-NOT-LOG'), false)
})
test('missing rows, null checks and privilege mismatches never pass', async () => {
  const { Client } = mock({ async query() { return { rows: [{ ...Object.fromEntries(CHECKS.map(k => [k, true])),
    no_role_memberships: false, no_database_create: null }] } } })
  const result = await verifyBoth({ Client, ...loaders })
  assert.ok(result.every(r => r.checks.no_role_memberships === false && r.checks.no_database_create === false))
  const missing = mock({ async query() { return { rows: [] } } })
  assert.ok((await verifyBoth({ Client: missing.Client, ...loaders })).every(r => !r.completed))
})
test('hung connect/query calls are bounded and sockets destroyed; idle errors are consumed', async () => {
  for (const operation of ['connect', 'query']) {
    const { Client, seen } = mock({ [operation]: () => new Promise(() => {}) })
    const result = await verifyBoth({ Client, ...loaders })
    assert.ok(result.every(r => !r.completed)); assert.ok(seen.every(c => c.destroyed && c.closed))
  }
  const { Client } = mock({ async connect() { this.emit('error', new Error('private diagnostic')) } })
  assert.ok((await verifyBoth({ Client, ...loaders })).every(r => !r.completed))
})

test('CLI cannot connect without explicit switch and importing it is inert', () => {
  const { spawnSync } = require('node:child_process')
  const script = require.resolve('../../scripts/verify-cloud-ai-database.cjs')
  assert.equal(typeof require(script).main, 'function')
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /requires --connect-read-only/)
})
test('metadata-only CLI requires neither credential reads nor database connection', () => {
  const { spawnSync } = require('node:child_process')
  const script = require.resolve('../../scripts/verify-cloud-ai-database.cjs')
  const source = `
    const fs = require('node:fs'), path = require('node:path');
    const originalRead = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (String(file).endsWith('.env')) throw new Error('Credential read forbidden');
      return originalRead.call(this, file, ...args);
    };
    const { Client } = require('./netlify/lib/cloud-ai/node_modules/pg');
    Client.prototype.connect = () => { throw new Error('Connection forbidden'); };
    fs.statSync = () => ({ isFile: () => true });
    require(${JSON.stringify(script)}).main(['--check-files']).then(code => process.exitCode = code);
  `
  const result = spawnSync(process.execPath, ['-e', source], { cwd: require('node:path').resolve(__dirname, '../..'), encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /PASS driver_resolution/)
  assert.match(result.stdout, /runtime file_metadata file_exists/)
  assert.equal(result.stderr, '')
})

test('server database modules and driver are absent from client import graphs and root dependencies', () => {
  const { readdirSync, readFileSync } = require('node:fs')
  const path = require('node:path')
  const root = path.resolve(__dirname, '../..')
  function inspect(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name)
      if (item.isDirectory()) inspect(file)
      else if (/\.(?:ts|tsx|js|cjs|mjs)$/.test(file)) {
        assert.doesNotMatch(readFileSync(file, 'utf8'), /database-(?:config|verify)|(?:require\(|from\s*)['"]pg['"]/, file)
      }
    }
  }
  for (const dir of ['src', 'electron', 'website/src', 'netlify/functions']) inspect(path.join(root, dir))
  assert.doesNotMatch(readFileSync(path.join(root, 'vite.config.ts'), 'utf8'), /database-(?:config|verify)/)
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies.pg, undefined)
  assert.equal(pkg.devDependencies.pg, undefined)
})
