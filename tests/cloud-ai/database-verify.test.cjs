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
    const fs = require('node:fs');
    const originalRead = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (String(file).endsWith('.env')) throw new Error('Credential read forbidden');
      return originalRead.call(this, file, ...args);
    };
    require('node:net').Socket.prototype.connect = () => { throw new Error('Connection forbidden'); };
    fs.statSync = () => ({ isFile: () => true });
    require(${JSON.stringify(script)}).main(['--check-files']).then(code => process.exitCode = code);
  `
  const result = spawnSync(process.execPath, ['-e', source], { cwd: require('node:path').resolve(__dirname, '../..'), encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /PASS driver_resolution/)
  assert.match(result.stdout, /runtime file_metadata file_exists/)
  assert.equal(result.stderr, '')
})

test('client imports and Electron packaging exclude the server database while root pg uses the server pin', async () => {
  const { readdirSync, readFileSync } = require('node:fs')
  const path = require('node:path')
  const ts = require('typescript')
  const root = path.resolve(__dirname, '../..')
  const repository = require.resolve('../../netlify/lib/cloud-ai/pg/repository.cjs')
  require(repository)
  const pg = require('node:module').createRequire(repository)('pg')
  assert.equal(require('./pg-driver.cjs'), pg)
  assert.equal(require('../../tools/desktop-cloud-preview/pg-driver.cjs'), pg)
  const readJson = relative => JSON.parse(readFileSync(path.join(root, relative), 'utf8'))
  const pkg = readJson('package.json')
  const rootLock = readJson('package-lock.json')
  const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
  const rootGroups = groups.filter(group => pkg[group]?.pg !== undefined)
  const lock = rootGroups.length ? rootLock : readJson('netlify/lib/cloud-ai/package-lock.json')
  const pin = rootGroups.length
    ? pkg[rootGroups[0]].pg
    : readJson('netlify/lib/cloud-ai/package.json').dependencies.pg
  assert.equal(pin, '8.23.1')
  for (const group of rootGroups.length ? rootGroups : ['dependencies']) {
    if (rootGroups.length) assert.equal(pkg[group].pg, pin, `package.json ${group}.pg`)
    assert.equal(lock.packages[''][group].pg, pin)
  }
  assert.equal(lock.packages['node_modules/pg'].version, pin)

  const config = path.join(root, 'tsconfig.app.json')
  const { options } = ts.getParsedCommandLineOfConfigFile(config, {}, ts.sys)
  const cache = ts.createModuleResolutionCache(root, ts.sys.useCaseSensitiveFileNames ? s => s : s => s.toLowerCase(), options)
  const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/
  const directDatabaseImport = /database-(?:config|verify)|(?:require\(|from\s*)['"]pg['"]/
  const visited = new Set()
  function walk(file) {
    if (visited.has(file)) return
    visited.add(file)
    const source = readFileSync(file, 'utf8')
    assert.doesNotMatch(source, directDatabaseImport, file)
    for (const { fileName: specifier } of ts.preProcessFile(source, true, true).importedFiles) {
      const imported = specifier.replaceAll('\\', '/')
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule?.resolvedFileName
      for (const target of [imported, resolved?.replaceAll('\\', '/') ?? '']) {
        assert.doesNotMatch(target, /(?:^|\/)pg-driver(?:\.cjs)?$/, file)
        assert.doesNotMatch(target, /^(?:pg|pg-pool|pg-native)(?:\/|$)|(?:^|\/)node_modules\/(?:@types\/)?pg(?:\/|$)/, file)
        assert.doesNotMatch(target, /(?:^|\/)netlify\/lib\/cloud-ai\/(?:pg(?:\/|$)|database-[^/]+|runtime(?:\.|$))/, file)
      }
      if (!resolved || !sourceFile.test(resolved)) continue
      const relative = path.relative(root, resolved).replaceAll('\\', '/')
      if (!relative.startsWith('../') && !path.isAbsolute(relative) && !relative.split('/').includes('node_modules'))
        walk(resolved)
    }
  }
  function inspect(dir, inspectFile) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name)
      if (item.isDirectory()) inspect(file, inspectFile)
      else if (sourceFile.test(file)) inspectFile(file)
    }
  }
  for (const dir of ['src', 'electron', 'website/src']) inspect(path.join(root, dir), walk)
  inspect(path.join(root, 'netlify/functions'), file => assert.doesNotMatch(readFileSync(file, 'utf8'), directDatabaseImport, file))
  assert.doesNotMatch(readFileSync(path.join(root, 'vite.config.ts'), 'utf8'), /database-(?:config|verify)/)

  const { getConfig } = require('app-builder-lib/out/util/config/config')
  const { getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher')
  const build = await getConfig(root)
  const output = path.resolve(root, build.directories?.output ?? 'dist')
  const packager = { projectDir: root, config: build, buildResourcesDir: build.directories?.buildResources ?? 'build',
    debugLogger: { isEnabled: false } }
  const expand = value => value
  const contains = (dir, file) => file === dir || file.startsWith(dir + path.sep)
  const forbidden = ['netlify/lib/cloud-ai', 'node_modules/pg'].map(dir => path.resolve(root, dir))
  const shipsPg = ['dependencies', 'optionalDependencies', 'peerDependencies'].some(group => pkg[group]?.pg !== undefined) ||
    Object.entries(rootLock.packages).some(([name, entry]) => /(?:^|\/)node_modules\/pg$/.test(name) && !entry.dev)

  for (const platform of [build.win ?? {}, build.mac ?? {}, build.linux ?? {}]) {
    const matchers = getMainFileMatchers(root, output, expand, platform, { info: packager }, output, false)
    for (const key of ['extraFiles', 'extraResources']) {
      matchers.push(...getFileMatchers(build, key, output, {
        macroExpander: expand, customBuildOptions: platform, globalOutDir: output, defaultSrc: root,
      }) ?? [])
    }
    for (const matcher of matchers) {
      for (const target of forbidden) {
        assert.equal(contains(target, matcher.from), false, `Electron fileset starts in ${matcher.from}`)
        if (contains(matcher.from, target))
          assert.equal(matcher.createFilter()(target, { isDirectory: () => true }), false, `Electron includes ${target}`)
      }
    }
    if (shipsPg) {
      // Electron Builder copies production dependencies separately from the app files allowlist.
      const deps = getNodeModuleFileMatcher(root, output, expand, platform, packager)
      const moduleFile = path.join('node_modules', 'pg', 'package.json')
      assert.equal(deps.isEmpty() || deps.createFilter()(path.join(root, moduleFile), {
        isDirectory: () => false, moduleFullFilePath: moduleFile,
      }), false, 'Electron production dependencies include pg')
    }
  }
})
