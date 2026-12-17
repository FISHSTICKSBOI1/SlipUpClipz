'use strict'

const { pilotSetting, pilotImage } = require('../../netlify/lib/cloud-ai/pilot-config.cjs')
// Usage: node salad-pilot-group.cjs create|read GROUP [PROBES_OR_RUN_PARAMS_JSON] --profile step2|step3|step4|step5

const { readFile } = require('node:fs/promises')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const {
  matchesSaladGroup, emptyStopped, groupName, uuid, gpu3090,
} = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')
const { matchesLogPilot, step5Image, runningAnchorMode, step5Admission, step4Image, step4Environment, step4TokenNames, tokenValue, tokenHash } =
  require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')

const organization = pilotSetting('saladOrganization')
const project = pilotSetting('saladProject')
const origin = 'https://api.salad.com'
const image = pilotImage('sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f')
const probeNames = ['startup_probe', 'readiness_probe', 'liveness_probe']
const credential = /^[\x21-\x7e]{1,512}$/
// Leave time for the inventory request and the Step 6 guard's startup wait.
const admissionHeadroomMs = 20_000
const pendingPollIntervalMs = 2_500
const pendingPollLimitMs = 60_000
const createFailureReasons = new Set([
  'create_ambiguous_absent', 'create_conflict', 'verify_exact', 'verify_config', 'verify_not_stopped',
  'verify_inventory', 'pending_required', 'create_failed',
])
const profiles = {
  step2: { image, command: ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py'] },
  step3: {
    image: pilotImage('sha256:ca770035db5a7ae1164c1d6d34c9d6d98aa35407d47388959e7a0bc4402873c9'),
    command: ['/bin/sh', '-c', '/opt/qwen/venv/bin/python -B /opt/qwen/salad_host_preflight.py; exec sleep 900'],
    startup_probe: step3Probe(0),
    readiness_probe: step3Probe(1),
    liveness_probe: step3Probe(0),
  },
}
profiles.step4 = {
  ...profiles.step3,
  image: step4Image(),
  command: ['/bin/sh', '-c', '/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py; exec sleep 900'],
}

profiles.step5 = {
  ...profiles.step4,
  image: step5Image(),
  windowMode: runningAnchorMode,
  command: ['/bin/sh', '-c', '/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py --step5; exec sleep 900'],
}

function step3Probe(exitCode) {
  return {
    exec: { command: ['/bin/sh', '-c', `exit ${exitCode}`] },
    initial_delay_seconds: 0, period_seconds: 10, timeout_seconds: 5, success_threshold: 1, failure_threshold: 3,
  }
}

async function maskedPrompt(label, { signal } = {}) {
  signal?.throwIfAborted()
  const input = process.stdin
  if (!input.isTTY || !process.stderr.isTTY || input.isRaw) throw Error('terminal required')
  process.stderr.write(label)
  let value = ''
  try {
    input.setRawMode(true)
    readline.emitKeypressEvents(input)
    return await new Promise((resolve, reject) => {
      function finish(callback, result) {
        input.removeListener('keypress', onKey)
        input.removeListener('end', onEnd)
        signal?.removeEventListener('abort', onEnd)
        callback(result)
      }
      function onEnd() { finish(reject, Error('prompt ended')) }
      function onKey(char, key) {
        if (key?.ctrl && ['c', 'd'].includes(key.name)) return onEnd()
        if (key?.name === 'return' || key?.name === 'enter') return finish(resolve, value)
        if (key?.name === 'backspace') value = value.slice(0, -1)
        else if (typeof char === 'string' && credential.test(char) && !key?.ctrl && !key?.meta) {
          value += char
          if (value.length > 512) onEnd()
        }
      }
      input.on('keypress', onKey)
      input.once('end', onEnd)
      signal?.addEventListener('abort', onEnd, { once: true })
      input.resume()
    })
  } finally {
    input.setRawMode(false)
    input.pause()
    process.stderr.write('\n')
  }
}

function saladApi({ key, base = origin, allowTestLoopback = false, group }) {
  if (!credential.test(key ?? '') || !groupName.test(group ?? '') ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
      !(base === origin || (allowTestLoopback && /^http:\/\/127\.0\.0\.1:[0-9]+$/.test(base)))) {
    throw Error('Salad configuration')
  }
  const organizationPath = base + '/api/public/organizations/' + organization
  const collection = organizationPath + '/projects/' + project + '/containers'
  const path = collection + '/' + group
  return async function request(method, suffix, expected, body, signal) {
    const headers = { 'Salad-Api-Key': key, 'Cache-Control': 'no-cache, no-store' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const url = suffix === 'log-entries' ? organizationPath + '/log-entries' : suffix === null ? collection : path + suffix
    const timeout = AbortSignal.timeout(10_000)
    const response = await fetch(url, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (response.status === expected && expected === 200) return response.json()
    if (response.status !== expected) {
      await response.body?.cancel().catch(() => {})
      throw Object.assign(Error('Salad response'), { status: response.status })
    }
    await response.body?.cancel()
  }
}

function exactGroup(record, group, id) {
  return record?.name === group && uuid.test(record.id ?? '') && (id === undefined || record.id === id) &&
    record.organization_name === organization && record.project_name === project
}

async function recoverCreatedGroup(request) {
  const window = AbortSignal.timeout(5_000)
  for (let attempt = 0; attempt < 3 && !window.aborted; attempt++) {
    try {
      const signal = AbortSignal.any([window, AbortSignal.timeout(1_500)])
      return await request('GET', '', 200, undefined, signal)
    } catch (error) {
      if (error.status !== undefined && error.status !== 404 && error.status < 500) break
      if (attempt < 2) await delay(250, undefined, { signal: window }).catch(() => {})
    }
  }
}

function approvedGroup(profile, probes, step5ImageOverride) {
  if (['step3', 'step4', 'step5'].includes(profile) && probes === undefined) {
    return { ...structuredClone(profiles[profile]), gpuClass: gpu3090,
      ...(profile === 'step5' && step5ImageOverride !== undefined && { image: step5ImageOverride }) }
  }
  if (profile !== 'step2') throw Error('Salad profile')
  const approved = { ...structuredClone(profiles.step2), gpuClass: gpu3090 }
  for (const name of probeNames) {
    const argv = probes?.[name]?.exec?.command
    if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg.length)) {
      throw Error('approved exec probes required')
    }
    approved[name] = probes[name]
  }
  return approved
}

function step4Target(params, tokenHashes, id) {
  return { ...approvedGroup('step4'), profile: 'step4', id, group: params.group, organization, project,
    environment: step4Environment(params), tokenHashes }
}

function step5Target(params, tokenHashes, id, step5ImageOverride) {
  return { ...step4Target(params, tokenHashes, id), ...approvedGroup('step5', undefined, step5ImageOverride), profile: 'step5' }
}

async function promptStep4Tokens(prompt = maskedPrompt, { hashesOnly = false, signal } = {}) {
  const tokens = {}
  for (const [name, label] of step4TokenNames.map((name, index) => [name, index ? 'secret' : 'ID'])) {
    const value = await prompt('Pilot tunnel service token ' + label + ' (masked): ', ...(signal ? [{ signal }] : []))
    if (typeof value !== 'string' || !tokenValue.test(value)) throw Error('token')
    tokens[name] = hashesOnly ? tokenHash(value) : value
  }
  return tokens
}

async function manageGroup({ action, group, profile = 'step2', probes, reader, params, tokens, step5ImageOverride,
  confirmPending, now = Date.now, ...connection }) {
  if (!['create', 'read'].includes(action)) throw Error('Salad action')
  if (profile === 'step5' && (!/^slipupclipz-cloud-desktop-synthetic-step5-[0-9a-f]{6}$/.test(group) ||
      (step5ImageOverride !== undefined && !connection.allowTestLoopback))) throw Error('step5 target')
  const approved = approvedGroup(profile, probes, step5ImageOverride)
  if (profile === 'step5' && action === 'create' && approved.image === step5Image() && /:0{64}$/.test(approved.image)) {
    throw Error('Step 5 image pending')
  }
  let expected
  if (['step4', 'step5'].includes(profile)) {
    if (params?.group !== group || !step4TokenNames.every(name =>
      typeof tokens?.[name] === 'string' && tokenValue.test(tokens[name]))) throw Error('step4 params')
    const hashes = Object.fromEntries(step4TokenNames.map(name => [name, tokenHash(tokens[name])]))
    expected = profile === 'step5' ? step5Target(params, hashes, undefined, step5ImageOverride) : step4Target(params, hashes)
  }
  const request = saladApi({ ...connection, group })
  let recovery
  let leaseStartedAt
  if (action === 'create') {
    if (!credential.test(reader?.username ?? '') || !credential.test(reader?.password ?? '')) {
      throw Error('registry reader credential')
    }
    const body = {
      name: group, replicas: 1, priority: 'high', autostart_policy: false, restart_policy: 'never',
      container: {
        image: approved.image, command: approved.command, image_caching: true,
        resources: { cpu: 4, memory: 16384, storage_amount: 53687091200, gpu_classes: [approved.gpuClass] },
        registry_authentication: { basic: { username: reader.username, password: reader.password } },
      },
    }
    for (const name of probeNames) body[name] = approved[name]
    if (expected) body.container.environment_variables = {
      ...expected.environment, ...Object.fromEntries(step4TokenNames.map(name => [name, tokens[name]])),
    }
    if (profile === 'step5') step5Admission(params, now())
    if (params?.profile === 'step6' && !confirmPending?.()) {
      throw Object.assign(Error('pending_required'), { reason: 'pending_required' })
    }
    leaseStartedAt = params?.preparedAt ?? now()
    try {
      await request('POST', null, 201, body)
    } catch (error) {
      if (error.status === 409) recovery = 'create_conflict'
      else if (error.status === undefined || error.status >= 500) recovery = 'create_ambiguous_absent'
      else throw error
    }
  }
  let record = recovery ? await recoverCreatedGroup(request) : await request('GET', '', 200)
  // The group UUID is not secret; the watchdog needs it even if verification below fails.
  const id = typeof record?.id === 'string' && uuid.test(record.id) && record.name === group ? record.id : null
  const failVerification = reason => Object.assign(Error('Salad group verification'), { groupId: id, reason })
  if (!record && recovery) throw failVerification(recovery)
  if (!exactGroup(record, group)) throw failVerification('verify_exact')
  if (action === 'create' && record.current_state?.status === 'pending') {
    const settleBy = profile === 'step5' ? params.admissionExpiresAt - admissionHeadroomMs : Infinity
    const settleBudget = Math.min(pendingPollLimitMs, settleBy - now())
    if (settleBudget <= 0) throw failVerification('verify_not_stopped')
    const signal = AbortSignal.timeout(settleBudget)
    while (record.current_state?.status === 'pending') {
      try {
        await delay(pendingPollIntervalMs, undefined, { signal })
        if (now() >= settleBy) break
        record = await request('GET', '', 200, undefined, signal)
        signal.throwIfAborted()
      } catch {
        throw failVerification(signal.aborted || now() >= settleBy ? 'verify_not_stopped' : 'verify_exact')
      }
      if (!exactGroup(record, group, id)) throw failVerification('verify_exact')
      if (now() >= settleBy) throw failVerification('verify_not_stopped')
    }
    if (record.current_state?.status === 'pending') throw failVerification('verify_not_stopped')
  }
  if (!(expected ? matchesLogPilot(record, { ...expected, id }, params.leaseId) : matchesSaladGroup(record, approved))) {
    throw failVerification('verify_config')
  }
  if (record.current_state?.status !== 'stopped') throw failVerification('verify_not_stopped')
  let inventory
  try {
    inventory = await request('GET', '/instances', 200, undefined,
      recovery ? AbortSignal.timeout(1_500) : undefined)
  } catch {
    throw failVerification('verify_inventory')
  }
  if (!emptyStopped(record, inventory?.instances)) throw failVerification('verify_inventory')
  if (recovery === 'create_conflict') {
    const createdAt = typeof record.create_time === 'string' ? Date.parse(record.create_time) : NaN
    if (!expected || !Number.isSafeInteger(leaseStartedAt) || !Number.isFinite(createdAt) ||
        createdAt < leaseStartedAt || createdAt > now() ||
        (profile === 'step5' && createdAt >= params.admissionExpiresAt)) throw failVerification(recovery)
  }
  return id
}

// Decrypt the existing CurrentUser DPAPI reader record (UTF-16LE, no entropy) in a child PowerShell.
// The token returns over the child's stdout pipe only: never argv, environment, console or logs.
function readReaderDpapi(record) {
  return { username: pilotSetting('registryUsername'), password: readDpapiSecret(record, 'ghcr-salad-pilot-reader.dpapi') }
}

// Same mechanism for any approved record name (e.g. salad-pilot-watchdog-member.dpapi).
function readDpapiSecret(record, expectedName) {
  const { execFileSync } = require('node:child_process')
  const { basename } = require('node:path')
  if (basename(record) !== expectedName) throw Error('credential record')
  const script = 'Add-Type -AssemblyName System.Security;' +
    '$b=[IO.File]::ReadAllBytes($env:SLIPUP_READER_RECORD);' +
    '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);' +
    '[Console]::Out.Write([Text.Encoding]::Unicode.GetString($p));[Array]::Clear($p,0,$p.Length)'
  // Only the record PATH (not secret) goes through the child's environment.
  const token = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20_000,
      env: { SystemRoot: process.env.SystemRoot, SLIPUP_READER_RECORD: record } })
  if (!credential.test(token) || token.length < 20) throw Error('credential record')
  return token
}

async function runCli(args, { prompt = maskedPrompt, run = manageGroup, output = console.log,
  readReader = readReaderDpapi, readManagement = readDpapiSecret, confirmPending,
  lookupDelay = delay, lookupTimeout = AbortSignal.timeout } = {}) {
  const [action, group, ...options] = args
  try {
    // Cleanup lookup reports identity only. It must never grant Create or Start admission.
    if (action === 'lookup') {
      const [flag, record] = options
      if (options.length !== 2 || flag !== '--management-dpapi' || !record) throw Error('usage')
      const key = readManagement(record, 'salad-pilot-api-key.dpapi')
      const request = saladApi({ key, group })
      const window = lookupTimeout(90_000)
      while (!window.aborted) {
        try {
          const signal = AbortSignal.any([window, AbortSignal.timeout(1_500)])
          const found = await request('GET', '', 200, undefined, signal)
          if (!exactGroup(found, group)) break
          output('GROUP_ID ' + found.id)
          return 0
        } catch (error) {
          if (error.status !== undefined && error.status !== 404 && error.status < 500) break
        }
        if (!window.aborted) await lookupDelay(3_000, undefined, { signal: window }).catch(() => {})
      }
      output('ALERT SALAD_PILOT_GROUP_ABSENT_AFTER_CREATE_FAILURE manual-check')
      return 1
    }
    const profileIndex = options.indexOf('--profile')
    if (profileIndex < 0 || !['create', 'read'].includes(action) || !groupName.test(group)) throw Error('usage')
    const [, profile] = options.splice(profileIndex, 2)
    const readerIndex = options.indexOf('--reader-dpapi')
    const dpapi = readerIndex >= 0
    const [, readerRecord] = dpapi ? options.splice(readerIndex, 2) : []
    // Optional: the saved Salad management record instead of the masked prompt (exact file name enforced).
    const managementIndex = options.indexOf('--management-dpapi')
    const [, managementRecord] = managementIndex >= 0 ? options.splice(managementIndex, 2) : []
    if ((managementIndex >= 0 && !managementRecord) || (dpapi && !readerRecord) || !['step2', 'step3', 'step4', 'step5'].includes(profile) ||
        options.length !== (profile === 'step3' ? 0 : 1)) throw Error('usage')
    const probes = profile === 'step2' ? JSON.parse(await readFile(options[0], 'utf8')) : undefined
    const params = ['step4', 'step5'].includes(profile) ? JSON.parse(await readFile(options[0], 'utf8')) : undefined
    approvedGroup(profile, probes)
    if (params) {
      if (params.group !== group) throw Error('step4 group')
      step4Environment(params)
    }
    const key = managementRecord ? readManagement(managementRecord, 'salad-pilot-api-key.dpapi')
      : await prompt('Salad management key: ')
    const reader = action !== 'create' ? undefined : dpapi ? readReader(readerRecord) : {
      username: await prompt('GHCR reader username: '), password: await prompt('GHCR read-only token: '),
    }
    const tokens = params ? await promptStep4Tokens(prompt) : undefined
    const id = await run({ action, group, profile, probes, key, reader, confirmPending,
      ...(params && { params, tokens }) })
    if (typeof id === 'string' && uuid.test(id)) output('GROUP_ID ' + id)
  } catch (error) {
    if (action === 'lookup') {
      output('ALERT SALAD_STEP6_CLEANUP_LOOKUP_FAILED manual-check')
      return 1
    }
    if (typeof error?.groupId === 'string' && uuid.test(error.groupId)) output('GROUP_ID ' + error.groupId)
    const reason = createFailureReasons.has(error?.reason) ? error.reason : 'create_failed'
    output('FAIL SALAD_PILOT_GROUP' + (action === 'create' ? ' ' + reason : ''))
    return 1
  }
  output('PASS SALAD_PILOT_GROUP')
  return 0
}

if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code })

module.exports = { manageGroup, runCli, maskedPrompt, saladApi, exactGroup, image, readDpapiSecret, approvedGroup,
  step4Target, step5Target, promptStep4Tokens }
