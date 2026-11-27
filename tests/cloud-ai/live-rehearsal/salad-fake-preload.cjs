'use strict'

// No-GPU rehearsal of the live step 4 Run path. Loaded ONLY via NODE_OPTIONS=--require in the rehearsal window,
// so every Node process the launcher starts (control host + supervisor, and the guard's emergency stop) gets:
//   * fetch replaced by an in-process fake Salad API; nothing reaches api.salad.com or any other host;
//   * every non-loopback socket refused (net/tls/http/https), as a second barrier;
//   * a JSON-lines evidence log of Salad calls and of each run/heartbeat write with its writer.
// At the fake POST /start, REHEARSAL_MODE=kill terminates the process 15 s later (crashed supervisor);
// REHEARSAL_MODE=stall freezes the event loop (hung supervisor).
// REHEARSAL_MODE=approve presents one synthetic fingerprint (type 0123456789abcdef);
// no worker enrolls, so expect enrollment-deadline retirement after approval.
// REHEARSAL_DRIFT=machine simulates a machine change 20 s after the first log read.
// Never used outside this rehearsal.

const fs = require('node:fs')
const net = require('node:net')
const tls = require('node:tls')
const http = require('node:http')
const https = require('node:https')
const path = require('node:path')
const { createHash } = require('node:crypto')

const dir = process.env.REHEARSAL_DIR
const log = process.env.REHEARSAL_LOG
const mode = process.env.REHEARSAL_MODE
if (!dir || !log || !['kill', 'stall', 'approve', 'step5-job'].includes(mode)) {
  process.stderr.write('REHEARSAL_PRELOAD_MISCONFIGURED\n')
  process.exit(97)
}
const record = event => fs.appendFileSync(log, JSON.stringify({ t: Date.now(), pid: process.pid, ...event }) + '\n')
record({ event: 'preload', argv: process.argv.slice(2, 3) })

// Dummy Access token values the operator types at the masked prompts. Not credentials.
const TOKENS = { TUNNEL_SERVICE_TOKEN_ID: 'rehearsal-id-0000.access', TUNNEL_SERVICE_TOKEN_SECRET: 'rehearsal-secret-not-real-0000' }

// ---- second barrier: loopback-only sockets ----
const loopback = host => host === undefined || host === null || host === 'localhost' || host === '::1' ||
  /^127\./.test(String(host)) || host === '::ffff:127.0.0.1'
const refuse = (what, host) => { record({ event: 'blocked', what, host: String(host) }); throw Error('rehearsal: non-loopback ' + what) }
const hostOf = args => {
  const [a, b] = args
  if (typeof a === 'object' && a !== null && !(a instanceof URL)) return a.host ?? a.hostname ?? (a.path ? 'local-pipe' : undefined)
  if (typeof a === 'number') return typeof b === 'string' ? b : undefined
  if (typeof a === 'string' && /^[a-z]+:/i.test(a)) return new URL(a).hostname
  return undefined
}
for (const [mod, name] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) {
  const original = mod[name]
  mod[name] = function (...args) {
    const host = hostOf(args)
    if (host !== 'local-pipe' && !loopback(host)) refuse(name, host)
    return original.apply(this, args)
  }
}
const socketConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = typeof options === 'object' && options !== null ? (options.path ? 'local-pipe' : options.host)
    : typeof options === 'number' ? args[1] : options
  if (host !== 'local-pipe' && typeof options !== 'string' && !loopback(host)) refuse('socket.connect', host)
  return socketConnect.apply(this, args)
}
for (const mod of [http, https]) {
  for (const name of ['request', 'get']) {
    const original = mod[name]
    mod[name] = function (...args) {
      const [a] = args
      const host = a instanceof URL ? a.hostname : typeof a === 'string' ? new URL(a).hostname : a?.hostname ?? a?.host
      if (!loopback(host)) refuse('http.' + name, host)
      return original.apply(this, args)
    }
  }
}

// ---- heartbeat writer attribution ----
const originalWrite = fs.writeFileSync
fs.writeFileSync = function (file, data, ...rest) {
  if (typeof file === 'string' && path.basename(file) === 'heartbeat') {
    // The first caller frame below this wrapper names the writer's file (interval callbacks included).
    const caller = new Error().stack.split(/\r?\n/)[2] ?? ''
    const writer = caller.includes('pilot-step4-control-host') ? 'setup'
      : caller.includes('salad-step3-supervisor') ? 'supervisor' : 'other'
    record({ event: 'heartbeat', writer })
  }
  return originalWrite.call(this, file, data, ...rest)
}

// The Step 5 loopback integration drives real enrollment and streams fixed
// Python status lines into disposable fake Salad log entries.
if (mode === 'step5-job') {
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    if (url.origin !== 'https://api.salad.com') refuse('fetch', url.hostname)
    if (url.pathname === '/api/public/organizations/slipupclipz/log-entries' && init.method === 'POST') {
      record({ event: 'step5-log-entries' })
      const items = JSON.parse(fs.readFileSync(path.join(dir, 'step5-logs.json'), 'utf8'))
      return Response.json({ organization_name: 'slipupclipz', items })
    }
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'step5-inventory.json'), 'utf8'))
    const base = '/api/public/organizations/slipupclipz/projects/default/containers/' + snapshot.record.name
    if (init.method === 'GET' && url.pathname === base) return Response.json(snapshot.record)
    if (init.method === 'GET' && url.pathname === base + '/instances') return Response.json({ instances: snapshot.instances })
    refuse('fetch', url.hostname)
  }
  return
}

// ---- fake Salad API (per process) ----
const params = JSON.parse(fs.readFileSync(path.join(dir, 'params.json'), 'utf8'))
const groupId = fs.readFileSync(path.join(dir, 'group-id.txt'), 'utf8').trim()
let status = 'stopped'
let deleted = false
const instanceId = '00000000-0000-4000-8000-000000000001'
const machineId = 'rehearsal-machine-01'
const fingerprint = '0123456789abcdef'.repeat(4)
let currentMachine = machineId
let fingerprintTime
let firstLogServed = false
const createdAt = new Date(Date.now() - 60_000).toISOString()
function groupRecord() {
  const { approvedGroup } = require('../../../tools/desktop-cloud-preview/salad-pilot-group.cjs')
  const { step4Environment } = require('../../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
  const approved = approvedGroup('step4')
  return { name: params.group, id: groupId, organization_name: 'slipupclipz', project_name: 'default',
    replicas: 1, priority: 'high', pending_change: false, autostart_policy: false, restart_policy: 'never',
    startup_probe: approved.startup_probe, readiness_probe: approved.readiness_probe, liveness_probe: approved.liveness_probe,
    create_time: createdAt,
    container: { image: approved.image, command: approved.command, image_caching: true,
      environment_variables: { ...step4Environment(params), ...TOKENS },
      resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [approved.gpuClass] } },
    current_state: { status, instance_status_counts: { allocating_count: 0, creating_count: 0,
      running_count: Number(status === 'running'), stopping_count: 0 } } }
}
const reply = (code, body) => new Response(body === undefined ? null : JSON.stringify(body),
  { status: code, headers: body === undefined ? {} : { 'Content-Type': 'application/json' } })

globalThis.fetch = async function fakeFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url)
  const method = (init.method ?? 'GET').toUpperCase()
  if (url.hostname !== 'api.salad.com') refuse('fetch', url.hostname)
  const base = '/api/public/organizations/slipupclipz/projects/default/containers/' + params.group
  const suffix = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : null
  record({ event: 'salad', method, path: suffix === null ? 'other:' + createHash('sha256').update(url.pathname).digest('hex').slice(0, 12) : suffix || '/' })
  if (mode === 'approve' && method === 'POST' && url.pathname === '/api/public/organizations/slipupclipz/log-entries') {
    const items = status === 'running' && fingerprintTime ? [{
      resource: { type: 'container', labels: { project_name: 'default', container_group_name: params.group,
        instance_id: instanceId, machine_id: machineId, stream: 'stdout' } },
      json_log: { slipup_enrollment_key: fingerprint, lease: params.leaseId, v: 1 },
      time: fingerprintTime, receive_time: fingerprintTime,
    }] : []
    record({ event: 'log-entries-served', count: items.length })
    if (!firstLogServed && process.env.REHEARSAL_DRIFT === 'machine') {
      setTimeout(() => {
        currentMachine = 'rehearsal-machine-02'
        record({ event: 'drift-begin', instance_id: instanceId, machine_id: currentMachine })
      }, 20_000).unref()
    }
    firstLogServed = true
    return reply(200, { organization_name: 'slipupclipz', items })
  }
  if (suffix === null) return reply(500)
  if (method === 'GET' && suffix === '') return deleted ? reply(404) : reply(200, groupRecord())
  if (method === 'GET' && suffix === '/instances') return reply(200, {
    instances: status === 'running' ? [{ instance_id: instanceId, machine_id: currentMachine, state: 'running' }] : [],
  })
  if (method === 'POST' && suffix === '/stop') { status = 'stopped'; return reply(202) }
  if (method === 'DELETE' && suffix === '') { deleted = true; return reply(202) }
  if (method === 'POST' && suffix === '/start') {
    record({ event: 'start-intercepted', mode })
    if (mode === 'approve') {
      status = 'pending'
      setTimeout(() => {
        if (status !== 'pending') return
        const runningAt = Date.now()
        if (runningAt <= params.startupDeadline) fingerprintTime = new Date(runningAt).toISOString()
        status = 'running'
        record({ event: 'running', instance_id: instanceId, machine_id: currentMachine })
      }, 10_000).unref()
      return reply(202)
    }
    if (mode === 'kill') {
      setTimeout(() => { record({ event: 'self-terminate' }); process.kill(process.pid, 'SIGKILL') }, 15_000)
      return new Promise(() => {})
    }
    // stall: let the 10 s supervisor beat fire once more, then freeze the event loop past the guard's 90 s.
    setTimeout(() => {
      record({ event: 'freeze-begin' })
      const until = Date.now() + 150_000
      while (Date.now() < until) { /* hung supervisor */ }
      record({ event: 'freeze-end-terminate' })
      process.kill(process.pid, 'SIGKILL')
    }, 12_000)
    return new Promise(() => {})
  }
  return reply(500)
}
