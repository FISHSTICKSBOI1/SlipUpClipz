'use strict'

// run|emergency-stop GROUP GROUP_ID LEASE_ID MAX_MINUTES PRIVATE_PEM PUBLIC_PEM OUT_DIR --watchdog-dpapi RECORD

const { createPrivateKey, createPublicKey } = require('node:crypto')
const { lstat, readFile, stat, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')
const { createRetirementSigner, createRetirementVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')
const { emptyStopped, groupName, matchesSaladGroup, uuid } = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')
const { approvedGroup, exactGroup, readDpapiSecret, saladApi } = require('./salad-pilot-group.cjs')

const pollInterval = 15_000
const logInterval = 30_000
const drainLimit = 600_000
const approved = approvedGroup('step3')
const fallback = 'MANUAL FALLBACK: Open the Salad portal, stop the exact container group, and verify its instances are gone.'
const phases = new Set(['allocating', 'creating', 'deploying', 'failed', 'pending', 'running', 'stopped', 'stopping', 'succeeded'])
const capabilityKeys = [
  'non_root', 'cgroup_v2_visible', 'cgroup_root_writable_by_probe',
  'instance_compute_inventory_available', 'independent_execution_fencing_verified',
]
const safeString = /^[A-Za-z0-9._:/-]{1,100}$/
const idClaim = /^(?:salad_)?(?:org|organization|project|group|container_group|machine|instance|container_group_instance)_id$/

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sanitizedLog(line, key) {
  if (!object(line)) return {}
  if (Object.keys(line).length === capabilityKeys.length + 1 && line.purpose === 'host_preflight_only' &&
      capabilityKeys.every(name => typeof line[name] === 'boolean')) {
    return { capability: line }
  }
  const raw = line.salad_identity
  if (Object.keys(line).length !== 1 || !object(raw)) return {}
  const safe = value => typeof value === 'string' && safeString.test(value) && !value.includes(key)
  if (Object.hasOwn(raw, 'error')) {
    return Object.keys(raw).length === 1 && typeof raw.error === 'string' &&
      // Digits allowed for the probe's sanitized causes (e.g. imds_fetch_failed_http_403, _os_101).
      /^[a-z0-9_]{1,48}$/.test(raw.error) && !raw.error.includes(key)
      ? { identity: { salad_identity: { error: raw.error } } } : {}
  }
  if (!object(raw.header) || !object(raw.claims) || !Array.isArray(raw.claim_names) ||
      typeof raw.signature_valid !== 'boolean' || !Number.isFinite(raw.lifetime_seconds)) return {}
  const header = Object.fromEntries(['alg', 'kid', 'typ'].filter(name => safe(raw.header[name]))
    .map(name => [name, raw.header[name]]))
  const claims = {}
  for (const [name, value] of Object.entries(raw.claims)) {
    if (!safe(name)) continue
    if ((name === 'iss' || name === 'aud' || idClaim.test(name)) && safe(value)) claims[name] = value
    if (name === 'aud' && Array.isArray(value) && value.every(safe)) claims.aud = value
    if (['exp', 'iat', 'nbf'].includes(name) && (Number.isFinite(value) || safe(value))) claims[name] = value
  }
  return { identity: { salad_identity: {
    header, claim_names: raw.claim_names.filter(safe), claims,
    signature_valid: raw.signature_valid, lifetime_seconds: raw.lifetime_seconds,
  } } }
}

function validate({ action, group, groupId, leaseId, maxMinutes }) {
  if (!['run', 'emergency-stop'].includes(action) || !groupName.test(group ?? '') || !uuid.test(groupId ?? '') ||
      // Max 12 min: the step3 container sleeps 900 s, so Stop always precedes its (undocumented) exit path.
      !uuid.test(leaseId ?? '') || !Number.isInteger(maxMinutes) || maxMinutes < 5 || maxMinutes > 12) {
    throw Error('setup')
  }
}

function httpStatus(error) {
  return Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : 0
}

async function supervise({ action, group, groupId, leaseId, maxMinutes, privateKey, publicKey, outDir,
  now = Date.now, monotonic = () => performance.now(), wait = sleep, events = process,
  output = console.log, ...connection }) {
  let stage = 'setup'
  let retiring = false
  const capture = {}
  const evidence = { instance_id: null, machine_id: null, phases: [] }
  const run = action === 'run'
  try {
    validate({ action, group, groupId, leaseId, maxMinutes })
    const receiptFile = join(outDir, 'receipt.json')
    const evidenceFile = join(outDir, 'evidence.json')
    let retired = false
    // Claude/Codex review: emergency-stop must never depend on the receipt keys. In run mode a key
    // problem aborts BEFORE Start (nothing billed); in emergency mode we still stop and delete.
    let sign = null
    let verify = null
    try {
      const signingKey = createPrivateKey(privateKey)
      const verifyingKey = createPublicKey(publicKey)
      const encoding = { format: 'der', type: 'spki' }
      if (!createPublicKey(signingKey).export(encoding).equals(verifyingKey.export(encoding))) throw Error('key binding')
      sign = createRetirementSigner({
        privateKey: signingKey, now, verifyRetirement: () => retired,
        // The host preflight probe has no worker generation to revoke.
        verifyRevocation: binding => binding.workerGeneration === null,
      })
      verify = createRetirementVerifier({ publicKey: verifyingKey, now })
    } catch (error) {
      if (run) throw error
    }
    if (run) {
      if (!(await stat(outDir)).isDirectory()) throw Error('output directory')
      for (const file of [receiptFile, evidenceFile]) {
        const existing = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (existing) throw Error('output exists')
      }
    }
    const request = saladApi({ ...connection, group })
    const readTarget = async signal => {
      const record = await request('GET', '', 200, undefined, signal)
      if (!exactGroup(record, group, groupId)) throw new TargetMismatch()
      return record
    }
    const poll = async signal => {
      const record = await readTarget(signal)
      const { instances } = await request('GET', '/instances', 200, undefined, signal)
      if (!Array.isArray(instances)) throw Error('instance inventory')
      const status = record.current_state?.status
      const state = phases.has(status) ? status : 'unknown'
      evidence.phases.push({ at: now(), state, instances: instances.length })
      output(`PHASE ${state} instances=${instances.length}`)
      return { record, instances }
    }

    stage = 'preflight'
    if (run) {
      const { record, instances } = await poll()
      if (!matchesSaladGroup(record, approved) || !emptyStopped(record, instances)) throw Error('preflight')
    }
    const beganAt = now()
    const beganMonotonic = monotonic()
    const duration = maxMinutes * 60_000
    const target = { group, groupId, leaseId, image: approved.image, deadline: beganAt + duration }
    const remainingRun = () => Math.min(target.deadline - now(), duration - (monotonic() - beganMonotonic))
    const interrupt = new AbortController()
    let interruption
    const handlers = ['SIGINT', 'SIGTERM', 'uncaughtException', 'unhandledRejection'].map(event => [
      event, () => {
        if (interruption) return
        interruption = event
        interrupt.abort()
      },
    ])
    for (const [event, handler] of handlers) events.on(event, handler)
    try {
      let reason = 'emergency-stop'
      let runStatus = 0
      if (run) {
        stage = 'start'
        try {
          // Let the single Start request settle before sending Stop, including on a signal.
          evidence.startRequestedAt = now()
          await request('POST', '/start', 202)
          stage = 'poll'
          reason = await observe()
        } catch (error) {
          reason = stage
          runStatus = httpStatus(error)
        }
        if (interruption) reason = interruption
        else if (stage === 'poll' && remainingRun() <= 0) reason = 'deadline'
      }
      evidence.reason = reason
      evidence.endedAt = now()

      retiring = true
      stage = 'stop'
      // Confirm the binding again before mutating a name-addressed resource.
      const drainDeadline = monotonic() + drainLimit
      while (true) {
        try {
          await readTarget(AbortSignal.timeout(timeUntil(drainDeadline)))
          break
        } catch (error) {
          const status = httpStatus(error)
          if (error instanceof TargetMismatch || (status >= 400 && status < 500 && status !== 429) ||
              monotonic() >= drainDeadline) throw error
          await wait(Math.min(pollInterval, timeUntil(drainDeadline)))
          if (monotonic() >= drainDeadline) throw error
        }
      }
      // Claude/Codex review: retry transient Stop failures (bounded), revalidating the exact group each time.
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          await request('POST', '/stop', 202, undefined, AbortSignal.timeout(timeUntil(drainDeadline)))
          evidence.stopAttempts = attempt
          break
        } catch (error) {
          evidence.stopHttpStatus = httpStatus(error)
          const status = evidence.stopHttpStatus
          if ((status >= 400 && status < 500 && status !== 429) || attempt === 4 || monotonic() >= drainDeadline) {
            output('STOP_NOT_CONFIRMED http=' + status)
            output(fallback)
            break
          }
          await wait(Math.min(pollInterval, timeUntil(drainDeadline)))
          await readTarget(AbortSignal.timeout(timeUntil(drainDeadline)))
        }
      }
      stage = 'drain'
      let stoppedAt
      let lastDrainError
      while (stoppedAt === undefined && monotonic() < drainDeadline) {
        const started = monotonic()
        try {
          const { record, instances } = await poll(AbortSignal.timeout(timeUntil(drainDeadline)))
          if (monotonic() >= drainDeadline) break
          if (emptyStopped(record, instances)) stoppedAt = monotonic()
          lastDrainError = undefined
        } catch (error) {
          if (error instanceof TargetMismatch) throw error
          lastDrainError = error
        }
        if (stoppedAt === undefined) await waitUntil(Math.min(started + pollInterval, drainDeadline))
      }
      if (stoppedAt === undefined) throw lastDrainError ?? Error('drain timeout')
      stage = 'confirm-stopped'
      await waitUntil(stoppedAt + pollInterval)
      const { record, instances } = await poll()
      if (!emptyStopped(record, instances)) throw Error('group resumed during retirement')
      stage = 'delete'
      await request('DELETE', '', 202)
      stage = 'absence'
      await request('GET', '', 404)
      await waitUntil(monotonic() + 5_000)
      await request('GET', '', 404)
      retired = true
      retiring = false

      if (!sign) {
        // Emergency stop without usable receipt keys: the group is verified deleted, but unsigned.
        output('RETIRED_WITHOUT_RECEIPT (group stopped, deleted and absent twice; receipt keys unavailable)')
        output('FAIL SALAD_STEP3 stage=receipt-keys http=0')
        return 1
      }
      stage = 'receipt'
      const signed = await sign(target, null)
      if (!verify(target, null, signed)) throw Error('receipt verification')
      evidence.retiredAt = signed.observedAt
      evidence.elapsedSeconds = (monotonic() - beganMonotonic) / 1000
      stage = 'write'
      const write = (file, data) => writeFile(file, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
      await write(receiptFile, { target, evidence: signed })
      await write(evidenceFile, { ...evidence, ...capture })

      if (interruption || (run && reason !== 'captured')) {
        output(`FAIL SALAD_STEP3 stage=${interruption ? 'interrupted' : reason} http=${runStatus}`)
        return 1
      }
      output('PASS SALAD_STEP3_PROBE')
      return 0
    } finally {
      for (const [event, handler] of handlers) events.removeListener(event, handler)
    }

    function timeUntil(deadline) {
      return Math.max(1, Math.ceil(deadline - monotonic()))
    }

    async function waitUntil(deadline) {
      while (monotonic() < deadline) await wait(timeUntil(deadline))
    }

    async function observe() {
      let nextLog = 0
      while (!interrupt.signal.aborted && remainingRun() > 0) {
        const polledAt = monotonic()
        const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(Math.ceil(remainingRun()))])
        const { record, instances } = await poll(signal)
        if (remainingRun() <= 0) return 'deadline'
        if (!matchesSaladGroup(record, approved)) return 'profile-drift'
        if (record.current_state?.status === 'failed') return 'group-failed'
        if (instances.length > 1) return 'multiple-instances'
        if (instances.length === 1) {
          const instanceId = instances[0]?.instance_id ?? instances[0]?.id
          const machineId = instances[0]?.machine_id
          if (typeof instanceId !== 'string' || !safeString.test(instanceId) || instanceId.includes(connection.key) ||
              (machineId != null && (typeof machineId !== 'string' || !safeString.test(machineId) ||
              machineId.includes(connection.key)))) return 'inventory'
          if ((evidence.instance_id !== null && instanceId !== evidence.instance_id) ||
              (machineId != null && evidence.machine_id !== null && machineId !== evidence.machine_id)) return 'reallocation'
          evidence.instance_id = instanceId
          evidence.machine_id ??= machineId ?? null
        }
        if (instances.length === 1 && evidence.machine_id !== null && monotonic() >= nextLog) {
          nextLog = monotonic() + logInterval
          await readLogs(signal)
          if (capture.capability && capture.identity) return 'captured'
        }
        const delay = Math.min(pollInterval - (monotonic() - polledAt), remainingRun())
        if (delay > 0) await wait(Math.ceil(delay), undefined, { signal: interrupt.signal })
      }
      return 'deadline'
    }

    async function readLogs(signal) {
      const timestamp = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
      let logs
      try {
        logs = await request('POST', 'log-entries', 200, {
          query: `resource.type = "container" and resource.labels.project_name = "default" and resource.labels.container_group_name = "${group}"`,
          start_time: timestamp(beganAt - 60_000), end_time: timestamp(now()), page_size: 100, sort_order: 'desc',
        }, signal)
      } catch (error) {
        if (error?.status === 429) return
        throw error
      }
      for (const item of Array.isArray(logs?.items) ? logs.items : []) {
        const labels = item?.resource?.labels
        if (labels?.container_group_name !== group || labels.instance_id !== evidence.instance_id ||
            labels.machine_id !== evidence.machine_id) continue
        const sanitized = sanitizedLog(item.json_log, connection.key)
        for (const kind of ['capability', 'identity']) {
          if (sanitized[kind] && !capture[kind]) {
            capture[kind] = sanitized[kind]
            evidence[kind + 'CapturedAt'] = now()
            output('CAPTURED ' + kind)
          }
        }
      }
    }
  } catch (error) {
    output(`FAIL SALAD_STEP3 stage=${stage} http=${httpStatus(error)}`)
    // Print the fallback whenever the group may exist in a started state (any stage after preflight).
    if (retiring || !run || !['setup', 'preflight'].includes(stage)) output(fallback)
    return 1
  }
}

class TargetMismatch extends Error {}

async function runCli(args, { readSecret = readDpapiSecret, run = supervise, output = console.log } = {}) {
  try {
    const [action, group, groupId, leaseId, minutes, privateFile, publicFile, outDir, flag, record] = args
    const input = { action, group, groupId, leaseId, maxMinutes: Number(minutes) }
    if (args.length !== 10 || !/^\d+$/.test(minutes) || flag !== '--watchdog-dpapi' || !record || !outDir) throw Error('usage')
    validate(input)
    const [privateKey, publicKey] = await Promise.all([readFile(privateFile), readFile(publicFile)])
    const key = readSecret(record, 'salad-pilot-watchdog-member.dpapi')
    return await run({ ...input, privateKey, publicKey, key, outDir, output })
  } catch {
    output('FAIL SALAD_STEP3 stage=setup http=0')
    return 1
  }
}

if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code })

module.exports = { supervise, runCli }
