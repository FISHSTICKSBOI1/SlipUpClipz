'use strict'

const { pilotSetting, pilotImage } = require('../pilot-config.cjs')
const { createHash, X509Certificate } = require('node:crypto')
const { createInterface } = require('node:readline/promises')
const { isDeepStrictEqual } = require('node:util')
const { isSyntheticPilotPolicy } = require('../synthetic-pilot-policy.cjs')
const { matchesSaladGroup, uuid, gpu3090 } = require('./salad-shared.cjs')

const mode = 'log-attested-synthetic'
const field = 'slipup_enrollment_key'
const sha = /^[0-9a-f]{64}$/
const machine = /^[A-Za-z0-9_-]{1,80}$/
const logReceiveSkewMs = 5_000
const completenessMs = 30_000
const invalid = () => Error('log_attestation_denied')
// Step 4 runs slim v3 (enrollment layer from repo: retry, check codes, 540 s ceiling client), derived by derive_salad_enrollment_slim_oci.py from v4
// (sha256:87da91fe..., kept as the full AI image). Live attempt 2 hit the startup deadline while the 7.5 GB v4 pulled.
const step4Image = () => pilotImage('sha256:60b531002fb6f860a72dd1be9aef7160d727e2de9a8c2bbedbe4120bb2c41372')
// Step 5 image v5: all 20 v4 layers + one top layer of repo modules (derive_salad_step5_oci.py).
const STEP5_IMAGE_DIGEST = '7f9cb21c7549135ed83423fde12dc2b8a21d89a9616ed335b4bf55c999e68fd5'
const step5Image = () => pilotImage('sha256:' + STEP5_IMAGE_DIGEST)
const runningAnchorMode = 'running-anchor'
const step5Windows = Object.freeze({
  admissionMs: 30 * 60_000, hardCeilingMs: 35 * 60_000, attestationMs: 5 * 60_000,
  runTailMs: 2 * 60_000, workerCeilingMs: 70 * 60_000, setupMs: 3 * 60_000,
})

function step5Admission(params, at) {
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(params?.preparedAt) ||
      params.admissionExpiresAt !== params.preparedAt + step5Windows.admissionMs ||
      params.startupDeadline !== params.preparedAt + step5Windows.workerCeilingMs ||
      at < params.preparedAt || at >= params.admissionExpiresAt) throw invalid()
  return { admittedAt: at, deadline: at + step5Windows.hardCeilingMs }
}

const step4TokenNames = Object.freeze(['TUNNEL_SERVICE_TOKEN_ID', 'TUNNEL_SERVICE_TOKEN_SECRET'])
const tokenValue = /^[\x21-\x7e]{1,512}$/
const hostname = /^(?=.{1,63}\.slipupclipz\.com$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.slipupclipz\.com$/
const tokenHash = value => createHash('sha256').update(value).digest('hex')

function step4Environment({ leaseId, caPem, startupDeadline, enrollHost, workerHost }) {
  if (typeof leaseId !== 'string' || !uuid.test(leaseId) || !Number.isSafeInteger(startupDeadline) ||
      startupDeadline <= 0 || typeof enrollHost !== 'string' || typeof workerHost !== 'string' ||
      !hostname.test(enrollHost) || !hostname.test(workerHost) || enrollHost === workerHost ||
      typeof caPem !== 'string' || !/^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----(?:\r?\n)?$/.test(caPem) ||
      !new X509Certificate(caPem).ca) throw invalid()
  return { SLIPUP_PILOT_LEASE: leaseId, SLIPUP_PILOT_CA_PEM: caPem,
    SLIPUP_PILOT_STARTUP_DEADLINE_MS: String(startupDeadline), SLIPUP_PILOT_ENROLL_HOST: enrollHost,
    SLIPUP_PILOT_WORKER_HOST: workerHost }
}

function matchesStep4Environment(env, target, leaseId) {
  try {
    const { environment, tokenHashes } = target
    const expected = step4Environment({ leaseId, caPem: environment.SLIPUP_PILOT_CA_PEM,
      startupDeadline: Number(environment.SLIPUP_PILOT_STARTUP_DEADLINE_MS),
      enrollHost: environment.SLIPUP_PILOT_ENROLL_HOST, workerHost: environment.SLIPUP_PILOT_WORKER_HOST })
    if (!isDeepStrictEqual(environment, expected) || !env ||
        Object.keys(env).length !== Object.keys(expected).length + step4TokenNames.length ||
        !step4TokenNames.every(name => Object.hasOwn(env, name) && typeof env[name] === 'string' &&
          tokenValue.test(env[name]) && tokenHash(env[name]) === tokenHashes?.[name])) return false
    return Object.entries(expected).every(([name, value]) => Object.hasOwn(env, name) && env[name] === value)
  } catch { return false }
}

function assertSyntheticMode({ enrollmentMode, syntheticOnly, syntheticPolicy, target }) {
  if (enrollmentMode !== mode || syntheticOnly !== true || !isSyntheticPilotPolicy(syntheticPolicy)) throw invalid()
  syntheticPolicy.assertTarget(target)
}

function singleRunning({ record, instances }) {
  if (!Array.isArray(instances) || instances.length > 1) throw invalid()
  if (instances.length === 0) return null
  const [instance] = instances
  const instanceId = instance?.instance_id ?? instance?.id
  if (!uuid.test(instanceId ?? '') || (instance.id !== undefined && instance.id !== instanceId)) throw invalid()
  if (instance.state !== 'running') return null
  if (record?.current_state?.status !== 'running' || !machine.test(instance.machine_id ?? '')) throw invalid()
  return { instanceId, machineId: instance.machine_id }
}

function matchesLogPilot(record, target, leaseId) {
  const env = record?.container?.environment_variables
  return record?.id === target.id && record.name === target.group &&
    record.organization_name === target.organization && record.project_name === target.project &&
    target.gpuClass === gpu3090 && Array.isArray(target.command) && target.command.length > 0 &&
    ['startup_probe', 'readiness_probe', 'liveness_probe'].every(name => target[name]?.exec?.command?.length) &&
    (target.profile === 'step5'
      ? target.windowMode === runningAnchorMode && matchesStep4Environment(env, target, leaseId)
      : target.profile === 'step4' || target.image === step4Image()
      ? target.image === step4Image() && matchesStep4Environment(env, target, leaseId) :
      isDeepStrictEqual(env, { SLIPUP_PILOT_LEASE: leaseId })) &&
    matchesSaladGroup({ ...record, container: { ...record.container, environment_variables: {} } }, target)
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw invalid()
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw invalid()
  // Keep sub-millisecond precision for comparisons and repeated event identity.
  const nanos = (value.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0')
  return BigInt(ms) * 1_000_000n + BigInt(nanos.slice(3))
}

function textAttestation(value) {
  if (typeof value !== 'string') return false
  if (value.includes(field)) return true
  try {
    const parsed = JSON.parse(value)
    return !!parsed && typeof parsed === 'object' && Object.hasOwn(parsed, field)
  } catch { return false }
}

function createLogObservation({ group, leaseId, start, startupDeadline, monotonic, windowMode }) {
  let first
  return (items, running) => {
    const events = new Map()
    for (const item of items) {
      const labels = item?.resource?.labels
      if (item?.resource?.type !== 'container' || labels?.project_name !== pilotSetting('saladProject') ||
          labels.container_group_name !== group) continue
      const payload = item.json_log
      if ([item.text_log, payload].some(textAttestation)) throw invalid()
      if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, field)) continue
      const keySha256 = payload[field]
      if (Object.hasOwn(item, 'text_log') || (labels.stream !== undefined && labels.stream !== 'stdout') ||
          Object.keys(payload).length !== 3 || !Object.hasOwn(payload, 'v') || !Object.hasOwn(payload, 'lease') ||
          payload.v !== 1 || payload.lease !== leaseId ||
          typeof keySha256 !== 'string' || !sha.test(keySha256) ||
          labels.instance_id !== running.instanceId || labels.machine_id !== running.machineId) throw invalid()
      const time = timestamp(item.time)
      const received = timestamp(item.receive_time)
      if (time < BigInt(start) * 1_000_000n || time > BigInt(startupDeadline) * 1_000_000n || received < time - BigInt(logReceiveSkewMs) * 1_000_000n ||
          (windowMode === runningAnchorMode && received > BigInt(startupDeadline) * 1_000_000n)) throw invalid()
      const hash = createHash('sha256').update(JSON.stringify([keySha256, payload.lease, payload.v])).digest('hex')
      const id = JSON.stringify([String(time), String(received), Object.entries(labels).sort(), hash])
      events.set(id, keySha256)
    }
    if (windowMode === runningAnchorMode) {
      if (new Set(events.values()).size > 1 || (first && !events.has(first.id))) throw invalid()
    } else if (events.size > 1 || (first && !events.has(first.id))) throw invalid()
    if (events.size === 0) return null
    const [[id, keySha256]] = events
    first ??= { id, at: monotonic() }
    return monotonic() - first.at >= completenessMs ? keySha256 : null
  }
}

const saladTime = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

// Bisect saturated pages with overlap at the boundary. An indivisible or too
// busy range cannot establish completeness, so it aborts the pilot.
async function readLogItems(request, { group, from: beginning, end, signal }) {
  const items = []
  const windows = [[beginning, end]]
  const pageSize = 100
  for (let queries = 0; windows.length; queries++) {
    if (queries === 16) throw invalid()
    const [from, to] = windows.pop()
    const { items: page, organization_name } = await request('POST', 'log-entries', 200, {
      query: `resource.type = "container" and resource.labels.project_name = "${pilotSetting('saladProject')}" and resource.labels.container_group_name = "${group}"`,
      // Salad requires YYYY-MM-DDTHH:MM:SSZ (no fraction; live-verified in step 3). Widen to whole
      // seconds; the payload filters (labels, time vs Start/deadline) still apply to every item.
      start_time: saladTime(Math.floor(from / 1000) * 1000), end_time: saladTime(Math.ceil(to / 1000) * 1000),
      page_size: pageSize, sort_order: 'desc',
    }, signal)
    if (!Array.isArray(page) || page.length > pageSize ||
        (organization_name !== undefined && organization_name !== pilotSetting('saladOrganization'))) throw invalid()
    items.push(...page)
    if (page.length < pageSize) continue
    const middle = Math.floor((from + to) / 2)
    if (middle <= from || middle + 1 >= to) throw invalid()
    windows.push([from, middle + 1], [middle, to])
  }
  return items
}

async function terminalPrompt(message, { signal }) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw invalid()
  const input = createInterface({ input: process.stdin, output: process.stderr })
  try { return await input.question(message, { signal }) }
  finally { input.close() }
}

async function requireOperator({ binding, group, keySha256, output, prompt = terminalPrompt, signal,
  approvalBudget, approvalDeadline }) {
  signal.throwIfAborted()
  output(`ENROLLMENT_APPROVAL group=${group} instance_id=${binding.instanceId} machine_id=${binding.machineId} lease=${binding.leaseId} fingerprint=${keySha256}`)
  output(`  instance_id: ${binding.instanceId}`)
  output(`  machine_id:  ${binding.machineId}`)
  output(`  fingerprint: ${keySha256}`)
  const localDeadline = new Date(approvalDeadline).toTimeString().slice(0, 8)
  output(`  approval time available: ${Math.ceil(approvalBudget / 1000)} s (until ${localDeadline} local)`)
  let cancel
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(invalid())
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    const answer = await Promise.race([
      aborted, prompt('Type the first 16 hex characters of the fingerprint: ', { signal }),
    ])
    if (signal.aborted || answer !== keySha256.slice(0, 16)) throw invalid()
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

module.exports = { mode, assertSyntheticMode, singleRunning, matchesLogPilot, createLogObservation, readLogItems,
  logReceiveSkewMs, requireOperator, runningAnchorMode, step5Windows, step5Admission, step5Image, step4Image, step4Environment, step4TokenNames, tokenValue, tokenHash }
