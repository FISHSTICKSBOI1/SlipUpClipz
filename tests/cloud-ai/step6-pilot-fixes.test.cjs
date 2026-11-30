'use strict'

const assert = require('node:assert/strict')
const { generateKeyPairSync } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { test } = require('node:test')
const { runInThisContext } = require('node:vm')
const { runCli } = require('../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
const { supervise } = require('../../tools/desktop-cloud-preview/salad-step3-supervisor.cjs')
const { step5Windows } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

const group = 'slipupclipz-cloud-desktop-synthetic-step5-abcdef'
const leaseId = '00000000-0000-4000-8000-000000000001'
const groupId = '00000000-0000-4000-8000-000000000002'
const groupLine = 'GROUP_ID ' + groupId
const timeout = () => { throw new DOMException('fixture timeout', 'TimeoutError') }

function createFixture(t, { post = timeout, absentReads = 0, pendingReads = 0, change = () => {},
  inventory = [], admissionRemaining = step5Windows.admissionMs - 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'slipup-step6-fixes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paramsFile = join(root, 'params.json')
  const preparedAt = Date.now() + admissionRemaining - step5Windows.admissionMs
  writeFileSync(paramsFile, JSON.stringify({
    group, leaseId, profile: 'step6', preparedAt, admissionExpiresAt: preparedAt + step5Windows.admissionMs,
    startupDeadline: preparedAt + step5Windows.workerCeilingMs,
    caPem: readFileSync(join(__dirname, 'tls-fixtures', 'localhost-cert.pem'), 'utf8'),
    enrollHost: 'fixture-enroll.slipupclipz.com', workerHost: 'fixture-worker.slipupclipz.com',
  }))
  const calls = []
  const exactPath = '/api/public/organizations/slipupclipz/projects/default/containers/' + group
  let record
  t.mock.method(globalThis, 'fetch', async (url, { method, body, signal }) => {
    assert.ok(signal instanceof AbortSignal)
    const path = new URL(url).pathname
    calls.push([method, path])
    if (method === 'POST') {
      assert.equal(path, exactPath.slice(0, -(group.length + 1)))
      record = { ...JSON.parse(body), id: groupId, organization_name: 'slipupclipz', project_name: 'default',
        create_time: new Date(preparedAt + 1000).toISOString(), pending_change: false,
        current_state: { status: 'stopped',
          instance_status_counts: { allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0 } } }
      change(record)
      return post()
    }
    assert.equal(method, 'GET')
    if (path === exactPath + '/instances') return Response.json({ instances: inventory })
    assert.equal(path, exactPath)
    if (!record || absentReads-- > 0) return new Response(null, { status: 404 })
    record.current_state.status = pendingReads-- > 0 ? 'pending' : 'stopped'
    return Response.json(record)
  })
  const output = []
  const lookupWindow = new AbortController()
  let lookupWaits = 0
  const args = ['create', group, paramsFile, '--profile', 'step5', '--reader-dpapi', 'fixture',
    '--management-dpapi', 'fixture']
  const invoke = (argv = args, options = {}) => runCli(argv, {
    confirmPending: () => true, output: line => output.push(line), readManagement: () => 'fixture-key',
    readReader: () => ({ username: 'fixture-reader', password: 'fixture-password' }),
    prompt: async label => label.includes('ID') ? 'fixture-token-id' : 'fixture-token-secret',
    lookupTimeout: ms => {
      assert.equal(ms, 90_000)
      return lookupWindow.signal
    },
    lookupDelay: async (ms, _value, { signal }) => {
      assert.equal(ms, 3_000)
      assert.equal(signal, lookupWindow.signal)
      if (++lookupWaits === 30) lookupWindow.abort()
    },
    ...options,
  })
  return { root, output, invoke, calls, exactPath }
}

test('Create recovers a timed-out POST, verifies the exact group and never re-POSTs', async t => {
  const f = createFixture(t, { absentReads: 1 })
  assert.equal(await f.invoke(), 0)
  assert.deepEqual(f.output, [groupLine, 'PASS SALAD_PILOT_GROUP'])
  assert.deepEqual(f.calls.slice(1), [
    ['GET', f.exactPath], ['GET', f.exactPath], ['GET', f.exactPath + '/instances'],
  ])
})

test('Create reports a fixed reason after bounded GETs find no group', async t => {
  const f = createFixture(t, { absentReads: Infinity })
  assert.equal(await f.invoke(), 1)
  assert.deepEqual(f.output, ['FAIL SALAD_PILOT_GROUP create_ambiguous_absent'])
  assert.deepEqual(f.calls.slice(1), Array.from({ length: 3 }, () => ['GET', f.exactPath]))
})

for (const [name, post] of [
  ['201', () => new Response(null, { status: 201 })],
  ['an ambiguous POST', timeout],
]) {
  test('Create waits for pending to become stopped after ' + name, async t => {
    const f = createFixture(t, { post, pendingReads: 1 })
    assert.equal(await f.invoke(), 0)
    assert.deepEqual(f.output, [groupLine, 'PASS SALAD_PILOT_GROUP'])
    assert.deepEqual(f.calls, [
      ['POST', f.exactPath.slice(0, -(group.length + 1))],
      ['GET', f.exactPath], ['GET', f.exactPath], ['GET', f.exactPath + '/instances'],
    ])
  })
}

for (const [admissionRemaining, expectedBudget] of [[23_500, 3_500], [19_000, null]]) {
  test('Create reserves admission headroom with ' + admissionRemaining + ' ms remaining', async t => {
    const now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const timeoutSignal = AbortSignal.timeout
    const requested = []
    const f = createFixture(t, {
      post: () => new Response(null, { status: 201 }), pendingReads: Infinity, admissionRemaining,
    })
    t.mock.method(AbortSignal, 'timeout', ms => {
      requested.push(ms)
      return timeoutSignal(ms === expectedBudget ? 25 : ms)
    })
    assert.equal(await f.invoke(), 1)
    assert.deepEqual(f.output, [groupLine, 'FAIL SALAD_PILOT_GROUP verify_not_stopped'])
    assert.deepEqual(f.calls.map(([method]) => method), ['POST', 'GET'])
    assert.deepEqual(requested, [10_000, 10_000, ...(expectedBudget === null ? [] : [expectedBudget])])
  })
}

test('Create reports verify_inventory when a stopped group has an instance', async t => {
  const f = createFixture(t, { post: () => new Response(null, { status: 201 }), inventory: [{ id: groupId }] })
  assert.equal(await f.invoke(), 1)
  assert.deepEqual(f.output, [groupLine, 'FAIL SALAD_PILOT_GROUP verify_inventory'])
  assert.deepEqual(f.calls.map(([method]) => method), ['POST', 'GET', 'GET'])
})

test('Create reports verify_exact when the group project differs', async t => {
  const f = createFixture(t, { post: () => new Response(null, { status: 201 }),
    change: record => { record.project_name = 'fixture-other-project' } })
  assert.equal(await f.invoke(), 1)
  assert.deepEqual(f.output, [groupLine, 'FAIL SALAD_PILOT_GROUP verify_exact'])
  assert.deepEqual(f.calls.map(([method]) => method), ['POST', 'GET'])
})

for (const [name, post] of [
  ['network error', () => { throw new TypeError('fixture network error') }],
  ['HTTP 503', () => new Response(null, { status: 503 })],
]) {
  test('Create recovers after ' + name, async t => {
    const f = createFixture(t, { post })
    assert.equal(await f.invoke(), 0)
    assert.deepEqual(f.output, [groupLine, 'PASS SALAD_PILOT_GROUP'])
    assert.deepEqual(f.calls.map(([method]) => method), ['POST', 'GET', 'GET'])
  })
}

for (const [name, change, reason] of [
  ['fresh matching lease', undefined],
  ['old record', record => { record.create_time = '2000-01-01T00:00:00Z' }, 'create_conflict'],
  ['wrong lease', record => { record.container.environment_variables.SLIPUP_PILOT_LEASE = groupId }, 'verify_config'],
]) {
  test('Create handles 409 with ' + name, async t => {
    const f = createFixture(t, { post: () => new Response(null, { status: 409 }), change })
    assert.equal(await f.invoke(), change ? 1 : 0)
    assert.deepEqual(f.output, [groupLine, reason ? 'FAIL SALAD_PILOT_GROUP ' + reason : 'PASS SALAD_PILOT_GROUP'])
    assert.deepEqual(f.calls.map(([method]) => method), reason === 'verify_config' ? ['POST', 'GET'] : ['POST', 'GET', 'GET'])
  })
}

// Run the actual CLI entry points with their process and external dependencies replaced.
function runTool(file, args, mocks, extraProcess = {}) {
  const filename = resolve(__dirname, '../../tools/desktop-cloud-preview', file)
  const load = createRequire(filename)
  const module = { exports: {} }
  const requireStub = name => Object.hasOwn(mocks, name) ? mocks[name] : load(name)
  requireStub.main = module
  const entry = runInThisContext('(function (require, module, process, console, __dirname) {\n' +
    readFileSync(filename, 'utf8') + '\n})', { filename })
  const output = []
  const processStub = Object.assign(new EventEmitter(), { argv: ['node', filename, ...args], ...extraProcess })
  const exited = new Promise(resolveExit => {
    Object.defineProperty(processStub, 'exitCode', { set: resolveExit })
  })
  entry(requireStub, module, processStub, { log: line => output.push(line), error: line => output.push(line) },
    dirname(filename))
  return { exited, output, exports: module.exports }
}

for (const [name, config, reason, lookup, stop] of [
  ['failed verification', { post: () => new Response(null, { status: 201 }),
    change: record => { record.container.environment_variables.TUNNEL_SERVICE_TOKEN_SECRET = 'wrong' } }, 'verify_config'],
  ['prolonged pending', { post: () => new Response(null, { status: 201 }), pendingReads: Infinity }, 'verify_not_stopped'],
  ['late exact-name lookup', { absentReads: 5 }, 'create_ambiguous_absent', 'found'],
  ['lookup failure', { absentReads: Infinity }, 'create_ambiguous_absent', 'absent'],
  ['emergency-stop error', { post: () => new Response(null, { status: 201 }), pendingReads: Infinity },
    'verify_not_stopped', undefined, 'throw'],
  ['emergency-stop nonzero exit', { post: () => new Response(null, { status: 201 }), pendingReads: Infinity },
    'verify_not_stopped', undefined, 'nonzero'],
]) {
  test('Step 6 refuses Start after ' + name, async t => {
    const f = createFixture(t, config)
    const timeoutSignal = AbortSignal.timeout
    t.mock.method(AbortSignal, 'timeout', ms => timeoutSignal(ms === 60_000 ? 25 : ms))
    const operations = []
    const forbidden = () => assert.fail('Start or guard reached after failed Create')
    const cli = runTool('pilot-step6-control-host.cjs', ['run-all', f.root, 'openssl', 'guard', f.root], {
      'node:child_process': { spawn: forbidden },
      './pilot-step4-control-host.cjs': { pilotTls: () => ({}), runCli: forbidden },
      './salad-pilot-group.cjs': { runCli: (args, options) => {
        operations.push(args[0])
        return f.invoke(args, options)
      } },
      './salad-step3-supervisor.cjs': { runCli: async ([action, name, id]) => {
        operations.push([action, name, id])
        if (stop === 'throw') throw Error('fixture emergency-stop error')
        return stop === 'nonzero' ? 1 : 0
      } },
      '../../netlify/lib/cloud-ai/step6-desktop.cjs': { listenStep6Session: async () => ({
        pending: { confirmed: () => true },
      }) },
    })
    assert.equal(await cli.exited, 1)
    assert.ok(cli.output.includes('FAIL SALAD_PILOT_GROUP ' + reason))
    const hasId = lookup !== 'absent'
    assert.equal(cli.output.includes(groupLine), hasId)
    assert.deepEqual(operations, [
      'create', ...(lookup ? ['lookup'] : []), ...(hasId ? [['emergency-stop', group, groupId]] : []),
    ])
    assert.deepEqual(f.calls.filter(([method]) => method === 'POST'), [['POST', f.exactPath.slice(0, -(group.length + 1))]])
    if (lookup === 'found') assert.deepEqual(f.calls.slice(1), Array.from({ length: 6 }, () => ['GET', f.exactPath]))
    if (hasId) assert.equal(readFileSync(join(f.root, 'group-id.txt'), 'utf8').trim(), groupId)
    assert.equal(existsSync(join(f.root, 'run-admission.json')), false)
    assert.equal(existsSync(join(f.root, 'run')), false)
    assert.equal(cli.output.includes('ALERT SALAD_STEP6_EMERGENCY_CLEANUP_UNCONFIRMED manual-check'), Boolean(stop))
    assert.equal(cli.output.includes('ALERT SALAD_PILOT_GROUP_ABSENT_AFTER_CREATE_FAILURE manual-check'), !hasId)
  })
}

test('Cleanup lookup alerts after the polling window and never sends a POST', async t => {
  const f = createFixture(t)
  assert.equal(await f.invoke(['lookup', group, '--management-dpapi', 'fixture']), 1)
  assert.deepEqual(f.output, ['ALERT SALAD_PILOT_GROUP_ABSENT_AFTER_CREATE_FAILURE manual-check'])
  assert.deepEqual(f.calls, Array.from({ length: 30 }, () => ['GET', f.exactPath]))
})

test('Cleanup lookup reports a fixed alert when the management credential cannot be read', async t => {
  const f = createFixture(t)
  assert.equal(await f.invoke(['lookup', group, '--management-dpapi', 'fixture'], {
    readManagement: () => { throw Error('fixture private detail') },
  }), 1)
  assert.deepEqual(f.output, ['ALERT SALAD_STEP6_CLEANUP_LOOKUP_FAILED manual-check'])
  assert.deepEqual(f.calls, [])
})

for (const [initialStatus, secondAbsence] of [['pending', 404], ['stopped', 404], ['pending', 200]]) {
  test('Emergency Stop HTTP 400 from ' + initialStatus + ' with second absence HTTP ' + secondAbsence, async t => {
    const root = mkdtempSync(join(tmpdir(), 'slipup-step6-stop-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const keys = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    const path = '/api/public/organizations/slipupclipz/projects/default/containers/' + group
    const calls = []
    let at = 0
    let deleted = false
    let absenceReads = 0
    t.mock.method(globalThis, 'fetch', async (url, { method }) => {
      const pathname = new URL(url).pathname
      calls.push([method, pathname, at])
      if (method === 'POST' && pathname === path + '/stop') return new Response(null, { status: 400 })
      if (method === 'DELETE' && pathname === path) {
        deleted = true
        return new Response(null, { status: 202 })
      }
      assert.equal(method, 'GET')
      if (pathname === path + '/instances') return Response.json({ instances: [] })
      assert.equal(pathname, path)
      if (deleted) return new Response(null, { status: ++absenceReads === 1 ? 404 : secondAbsence })
      return Response.json({
        name: group, id: groupId, organization_name: 'slipupclipz', project_name: 'default',
        current_state: { status: at === 0 ? initialStatus : 'stopped',
          instance_status_counts: { allocating_count: 0, creating_count: 0, running_count: 0, stopping_count: 0 } },
      })
    })
    const output = []
    assert.equal(await supervise({
      action: 'emergency-stop', group, groupId, leaseId, maxMinutes: 5, profile: 'step5', ...keys,
      key: 'fixture-key', outDir: root, events: new EventEmitter(),
      monotonic: () => at, wait: async ms => { at += ms }, output: line => output.push(line),
    }), 1)
    assert.deepEqual(calls.filter(([method]) => method === 'POST'), [['POST', path + '/stop', 0]])
    assert.deepEqual(calls.slice(-3).map(([method, pathname]) => [method, pathname]),
      [['DELETE', path], ['GET', path], ['GET', path]])
    assert.equal(calls.at(-1)[2] - calls.at(-2)[2], 5_000)
    assert.ok(output.includes('STOP_NOT_CONFIRMED http=400'))
    assert.equal(output.some(line => line.startsWith('MANUAL FALLBACK')), secondAbsence !== 404)
    assert.equal(output.some(line => line.startsWith('RETIRED_WITHOUT_RECEIPT')), secondAbsence === 404)
  })
}

test('Only the live Step 6 CLI opts out of hiding the Electron window', async () => {
  for (const args of [[], ['step6', 'session.json', 'ca.pem']]) {
    const spawnOptions = []
    let builds = 0
    let finish
    const packaged = new Promise(resolvePackage => { finish = resolvePackage })
    const cli = runTool('packaged-smoke.cjs', args, {
      'esbuild': { build: async () => { builds++ } },
      '@electron/asar': { createPackage: async () => {} },
      'electron': 'fixture-electron',
      'node:os': { tmpdir: () => 'fixture' },
      'node:fs': { realpathSync: path => path, mkdtempSync: prefix => prefix + 'test',
        mkdirSync() {}, copyFileSync() {}, writeFileSync() {}, readFileSync: () => Buffer.alloc(0), rmSync: finish },
      'node:child_process': { spawn(executable, argv, options) {
        assert.equal(executable, 'fixture-electron')
        spawnOptions.push(options)
        const child = new EventEmitter()
        queueMicrotask(() => child.emit('close', 0))
        return child
      } },
    }, { env: { ELECTRON_NO_SANDBOX: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0' } })
    if (!args.length) {
      assert.equal(await cli.exited, 1)
      assert.equal(builds, 0)
      assert.deepEqual(spawnOptions, [])
      continue
    }
    await Promise.race([packaged, cli.exited.then(() => assert.fail(cli.output.join('\n')))])
    assert.deepEqual(cli.output, [])
    assert.equal(spawnOptions.length, 1)
    assert.equal(spawnOptions[0].windowsHide, false)
    assert.equal(spawnOptions[0].stdio, 'inherit')
    assert.equal(spawnOptions[0].signal, undefined)
    await cli.exports.launchPreview('app.asar', ['profile', 'step6', 'session.json', 'ca.pem', 'queue'])
    assert.equal(spawnOptions[1].windowsHide, true)
    assert.deepEqual(spawnOptions[1].env, {})
  }
})
