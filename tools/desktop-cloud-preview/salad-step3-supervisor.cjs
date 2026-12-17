'use strict'

const { pilotSetting } = require('../../netlify/lib/cloud-ai/pilot-config.cjs')
// run|emergency-stop GROUP GROUP_ID LEASE_ID MAX_MINUTES PRIVATE_PEM PUBLIC_PEM OUT_DIR --watchdog-dpapi RECORD
// The isolated control host can supply a branded composition and opt in with --log-attested-synthetic.
// Use --profile step4 with that composition for worker enrollment.

const { createPrivateKey, createPublicKey } = require('node:crypto')
const { lstat, readFile, stat, writeFile } = require('node:fs/promises')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { setTimeout: sleep } = require('node:timers/promises')
const { createRetirementSigner, createRetirementVerifier } = require('../../netlify/lib/cloud-ai/provider/salad-retirement.cjs')
const { emptyStopped, groupName, matchesSaladGroup, uuid } = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')
const { mode, assertSyntheticMode, singleRunning, matchesLogPilot, createLogObservation, readLogItems, requireOperator, runningAnchorMode, step5Windows, step5Image } =
  require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { approvedGroup, exactGroup, readDpapiSecret, saladApi } = require('./salad-pilot-group.cjs')

const pollInterval = 15_000
const logInterval = 30_000
const drainLimit = 600_000
const attestationCallLimit = 5_000
const approved = approvedGroup('step3')
const fallback = 'MANUAL FALLBACK: Open the Salad portal, stop the exact container group, and verify its instances are gone.'
const step5GroupName = /^slipupclipz-cloud-desktop-synthetic-step5-[0-9a-f]{6}$/
const phases = new Set(['allocating', 'creating', 'deploying', 'failed', 'pending', 'running', 'stopped', 'stopping', 'succeeded'])
const instanceStates = new Set(['allocating', 'creating', 'downloading', 'running', 'stopping', 'stopped', 'failed', 'succeeded'])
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

function validate({ action, group, groupId, leaseId, maxMinutes, profile }) {
  if (!['run', 'emergency-stop'].includes(action) || !(profile === 'step5' ? step5GroupName : groupName).test(group ?? '') || !uuid.test(groupId ?? '') ||
      // Max 22 min from Start. The container's 900 s sleep begins only after the image download
      // (7-10 min live) and probe/enrollment, so Stop still precedes its (undocumented) exit path.
      // Download time is unbilled; the step 3 launcher keeps its own tighter 12 min limit.
      !uuid.test(leaseId ?? '') || !Number.isInteger(maxMinutes) || maxMinutes < 5 || maxMinutes > (profile === 'step5' ? step5Windows.hardCeilingMs / 60_000 : 22)) {
    throw Error('setup')
  }
}

function httpStatus(error) {
  return Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : 0
}

function saladInventory(request, group, groupId) {
  const readTarget = async signal => {
    const record = await request('GET', '', 200, undefined, signal)
    if (!exactGroup(record, group, groupId)) throw new TargetMismatch()
    return record
  }
  return {
    readTarget,
    async readInventory({ signal } = {}) {
      const record = await readTarget(signal)
      const { instances } = await request('GET', '/instances', 200, undefined, signal)
      if (!Array.isArray(instances)) throw Error('instance inventory')
      return { record, instances }
    },
  }
}

function createSaladEnrollmentInventory({ group, groupId, ...connection }) {
  if (!uuid.test(groupId ?? '')) throw Error('inventory target')
  return saladInventory(saladApi({ ...connection, group }), group, groupId).readInventory
}

async function supervise({ action, group, groupId, leaseId, maxMinutes, privateKey, publicKey, outDir,
  now = Date.now, monotonic = () => performance.now(), wait = sleep, events = process,
  output = console.log, enrollmentMode, logAttestation, profile = 'step3', ...connection }) {
  let stage = 'setup'
  let retiring = false
  let deferStopFallback = false
  const capture = {}
  const evidence = { instance_id: null, machine_id: null, phases: [] }
  const run = action === 'run'
  const logMode = enrollmentMode === mode
  const step5 = profile === 'step5'
  const label = step5 ? 'SALAD_STEP5' : profile === 'step4' ? 'SALAD_STEP4' : 'SALAD_STEP3'
  let revocation
  try {
    validate({ action, group, groupId, leaseId, maxMinutes, profile })
    if ((enrollmentMode !== undefined && enrollmentMode !== 'imds' && !logMode) ||
        (!logMode && logAttestation !== undefined) || connection.fallback !== undefined ||
        !['step3', 'step4', 'step5'].includes(profile) || ((profile === 'step4' || step5) && run && !logMode)) throw Error('mode')
    const log = logMode ? logConfig() : null
    const receiptFile = join(outDir, 'receipt.json')
    const evidenceFile = join(outDir, 'evidence.json')
    let retired = false
    const writeEvidence = () => writeFile(evidenceFile, JSON.stringify({ ...evidence, ...capture }) + '\n',
      { flag: 'wx', mode: 0o600 })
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
        verifyRevocation: binding => logMode || profile === 'step4' || step5
          ? !!revocation && binding.workerGeneration === revocation.workerGeneration
          : binding.workerGeneration === null,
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
    const { readTarget, readInventory } = saladInventory(request, group, groupId)
    const poll = async signal => {
      const { record, instances } = await readInventory({ signal })
      const status = record.current_state?.status
      const state = phases.has(status) ? status : 'unknown'
      evidence.phases.push({ at: now(), state, instances: instances.length })
      output(`PHASE ${state} instances=${instances.length}`)
      return { record, instances }
    }

    stage = 'preflight'
    let logsFrom
    if (run) {
      const { record, instances } = await poll()
      if (!matchesProfile(record) || !emptyStopped(record, instances)) throw Error('preflight')
      if (logMode) {
        const createdAt = typeof record.create_time === 'string' ? Date.parse(record.create_time) : NaN
        if (!Number.isSafeInteger(createdAt) || createdAt > now()) throw Error('group creation time')
        logsFrom = Math.min(createdAt, now() - 60_000)
      }
    }
    const beganAt = now()
    const beganMonotonic = monotonic()
    const deadline = log?.deadline ?? beganAt + maxMinutes * 60_000
    const duration = deadline - beganAt
    if (logMode && run && (duration > maxMinutes * 60_000 || log.startupDeadline <= beganAt)) throw Error('deadline')
    const target = { group, groupId, leaseId, image: log?.profile.image ?? approvedGroup(profile).image, deadline }
    const logBinding = logMode ? Object.freeze({ organization: pilotSetting('saladOrganization'), project: pilotSetting('saladProject'),
      groupId, leaseId, generationId: log.generationId, deadline }) : null
    const armBinding = logMode ? Object.freeze({ ...target, hourlyMicros: log.profile.hourlyMicros }) : null
    let runningWindow
    const remainingHard = () => Math.min(target.deadline - now(), duration - (monotonic() - beganMonotonic))
    const remainingRun = () => runningWindow
      ? Math.min(remainingHard(), runningWindow.runDeadline - now(),
        runningWindow.runDeadline - runningWindow.at - (monotonic() - runningWindow.monotonicAt))
      : remainingHard()
    const invalidLogEvidence = Error('attestation-evidence-invalid')
    const observedDrift = Error('attestation drift')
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
    // Liveness for the launcher's independent guard (review finding: a killed supervisor delayed
    // emergency Stop until deadline+15 min). A timer, not the poll loop, so operator prompts keep it fresh.
    const beat = () => { try { writeFileSync(join(outDir, 'heartbeat'), String(Date.now())) } catch { /* guard treats a stale beat as dead */ } }
    beat()
    const heartbeat = setInterval(beat, 10_000)
    heartbeat.unref?.()
    try {
      let reason = 'emergency-stop'
      let runStatus = 0
      let compromised = false
      if (run) {
        if (logMode && await attestationCall(options => step5
          ? log.controller.reserveRunningAnchor(logBinding, options)
          : log.controller.reserve(logBinding, log.startupDeadline, options),
          interrupt.signal, log.startupDeadline - now()) !== true) throw Error('reservation')
        stage = 'start'
        try {
          const startCutoff = step5 ? log.setupDeadline : log?.startupDeadline
          if (step5 && now() >= startCutoff) throw Error('setup window')
          if (logMode && (interrupt.signal.aborted ||
              await attestationCall(({ signal }) => log.authority.claimOneShotStart(armBinding, signal),
                interrupt.signal, startCutoff - now()) !== true ||
              interrupt.signal.aborted || now() >= startCutoff)) throw Error('watchdog')
          if (log?.confirmPending && !log.confirmPending()) throw Error('pending_required')
          // Let the single Start request settle before sending Stop, including on a signal.
          evidence.startRequestedAt = now()
          await request('POST', '/start', 202)
          stage = 'poll'
          reason = await (logMode ? observeAttestation() : observe())
        } catch (error) {
          if (error === invalidLogEvidence) reason = invalidLogEvidence.message
          else if (error === observedDrift) reason = 'attestation-drift'
          else reason = step5 && stage === 'poll' && remainingRun() <= 0 ? 'deadline' : stage
          runStatus = httpStatus(error)
        }
        compromised = ['poll', 'attestation-drift'].includes(reason) && !interrupt.signal.aborted
        if (interruption) reason = interruption
        else if (!logMode && stage === 'poll' && remainingRun() <= 0) reason = 'deadline'
      }
      evidence.reason = reason
      evidence.endedAt = now()

      log?.observeSupervisor?.({ phase: 'stopping' })
      retiring = true
      if (logMode) {
        if (compromised) output(`ALERT ATTESTATION_COMPROMISED cause=${evidence.firstDriftCause ?? 'unknown'}`)
        revocation = await closeAttestation(compromised)
        if (!revocation) {
          output('ALERT REVOCATION_UNCONFIRMED')
          output(fallback)
        }
      }
      stage = 'stop'
      // Confirm the binding again before mutating a name-addressed resource.
      const drainDeadline = monotonic() + drainLimit
      let beforeStop
      while (true) {
        try {
          beforeStop = await readTarget(AbortSignal.timeout(timeUntil(drainDeadline)))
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
            // For emergency Stop on a pending or stopped group, let retirement checks
            // determine whether portal action is needed. A failed check still reports fallback.
            deferStopFallback = !run && status === 400 && ['pending', 'stopped'].includes(beforeStop.current_state?.status)
            if (!deferStopFallback) output(fallback)
            break
          }
          await wait(Math.min(pollInterval, timeUntil(drainDeadline)))
          beforeStop = await readTarget(AbortSignal.timeout(timeUntil(drainDeadline)))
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

      if (!sign || ((profile === 'step4' || step5) && !logMode)) {
        // Emergency stop without usable receipt keys: the group is verified deleted, but unsigned.
        output(sign ? 'RETIRED_WITHOUT_RECEIPT (group stopped, deleted and absent twice; revocation unconfirmed)'
          : 'RETIRED_WITHOUT_RECEIPT (group stopped, deleted and absent twice; receipt keys unavailable)')
        output(`FAIL ${label} stage=${sign ? 'revocation-unconfirmed' : 'receipt-keys'} http=0`)
        if (logMode) await writeEvidence().catch(() => {})
        return 1
      }
      stage = 'receipt'
      if (logMode && !revocation) revocation = await closeAttestation(compromised)
      const workerGeneration = revocation?.workerGeneration ?? null
      const signed = await sign(target, workerGeneration)
      if (!verify(target, workerGeneration, signed)) throw Error('receipt verification')
      evidence.retiredAt = signed.observedAt
      evidence.elapsedSeconds = (monotonic() - beganMonotonic) / 1000
      stage = 'write'
      const write = (file, data) => writeFile(file, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
      await write(receiptFile, { target, evidence: signed })
      await writeEvidence()

      if (interruption || (run && !(step5 ? reason === 'verified-result' : ['captured', 'credential-expired'].includes(reason)))) {
        const denial = !interruption && reason === 'no-verified-result' && logAttestation?.lastDenialReason?.()
        output(`FAIL ${label} stage=${interruption ? 'interrupted' : reason} http=${runStatus}${denial ? ' reason=' + denial : ''}`)
        return 1
      }
      output(logMode ? `PASS ${label}_LOG_ATTESTED_SYNTHETIC` : 'PASS SALAD_STEP3_PROBE')
      log?.onRetired?.(signed.observedAt)
      return 0
    } catch (error) {
      if (logMode && evidence.attestationPolls) await writeEvidence().catch(() => {})
      throw error
    } finally {
      clearInterval(heartbeat)
      for (const [event, handler] of handlers) events.removeListener(event, handler)
    }

    function timeUntil(deadline) {
      return Math.max(1, Math.ceil(deadline - monotonic()))
    }

    async function waitUntil(deadline) {
      while (monotonic() < deadline) await wait(timeUntil(deadline))
    }

    function matchesProfile(record) {
      return logMode ? matchesLogPilot(record, log.profile, leaseId) : matchesSaladGroup(record, approved)
    }

    async function attestationCall(action, parent, budget = attestationCallLimit) {
      parent?.throwIfAborted()
      const timeoutMs = Math.min(attestationCallLimit, Math.max(1, Math.ceil(budget)))
      const timeout = new AbortController()
      const signal = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal
      const timer = setTimeout(() => timeout.abort(), timeoutMs)
      let abort
      try {
        const elapsed = new Promise((_, reject) => {
          abort = () => reject(signal.reason)
          signal.addEventListener('abort', abort, { once: true })
        })
        const result = await Promise.race([elapsed, Promise.resolve().then(() => {
          signal.throwIfAborted()
          return action({ signal, timeoutMs })
        })])
        signal.throwIfAborted()
        return result
      } finally {
        signal.removeEventListener('abort', abort)
        clearTimeout(timer)
      }
    }

    async function closeAttestation(compromised) {
      try {
        const closed = await attestationCall(options => log.controller.close(logBinding, compromised, options))
        return closed && (closed.workerGeneration === null || closed.workerGeneration === logBinding.generationId) ? closed : null
      } catch { return null }
    }

    async function observeAttestation() {
      const start = evidence.startRequestedAt
      const startupRemaining = () => Math.min(remainingRun(), runningWindow
        ? Math.min(runningWindow.attestationCutoff - now(), runningWindow.attestationCutoff - runningWindow.at -
          (monotonic() - runningWindow.monotonicAt))
        : log.startupDeadline - now())
      let observeLogs = step5 ? null :
        createLogObservation({ group, leaseId, start, startupDeadline: log.startupDeadline, monotonic })
      let nextLog = 0
      let seenInstance
      let seenMachine
      let bound
      let operatorApproved = false
      let approvedKey
      let recordedExpiry
      evidence.attestationPolls = []
      let pollEvidence
      const note = cause => {
        pollEvidence.branch = cause
        evidence.firstDriftCause ??= cause
      }
      const drift = cause => {
        note(cause)
        return bound ? observedDrift : Error('attestation drift')
      }
      const driftResult = cause => { note(cause); return 'attestation-drift' }
      const hostDrift = () => {
        const cause = step5 && log.inventoryDrifted?.()
        return ['profile_mismatch', 'instance_mismatch', 'inventory_timeout', 'inventory_read_error'].includes(cause)
          ? cause : cause ? 'instance_mismatch' : null
      }
      const within = ms => AbortSignal.any([interrupt.signal, AbortSignal.timeout(Math.max(1, Math.ceil(ms)))])
      const checkInventory = async signal => {
        let snapshot
        try { snapshot = await poll(signal) }
        catch (error) {
          const cause = inventoryFailure(error, signal)
          if (bound && error instanceof TargetMismatch) throw drift(cause)
          if (!interrupt.signal.aborted) note(cause)
          throw error
        }
        const at = now()
        const monotonicAt = monotonic()
        const instance = snapshot.instances[0]
        pollEvidence.instanceSubstate = snapshot.instances.length > 1 ? 'multiple' : !instance ? 'absent' :
          instanceStates.has(instance.state) ? instance.state : 'unknown'
        if (!matchesProfile(snapshot.record)) throw drift('profile_mismatch')
        let current
        try {
          current = !['failed','succeeded','stopped'].includes(snapshot.record.current_state?.status) &&
            await attestationCall(({ signal }) => log.authority.supervisionIsCurrent(armBinding, signal), signal)
        } catch (error) {
          if (!interrupt.signal.aborted) note('profile_guard')
          throw error
        }
        if (current !== true) throw drift('profile_guard')
        const cause = hostDrift()
        if (cause) throw drift(cause)
        let running
        try { running = singleRunning(snapshot) }
        catch (error) { if (bound) throw drift('instance_mismatch'); note('instance_mismatch'); throw error }
        if (step5 && !bound && running) {
          if (remainingHard() <= 0 || at >= deadline) return
          const window = await attestationCall(options => log.controller.latchRunningAnchor(logBinding,
            { start, at, monotonicAt, ...running }, options), signal, remainingHard())
          if (!window) throw Error('running anchor')
          runningWindow = Object.freeze({ ...window, at, monotonicAt })
          evidence.runningAnchor = runningWindow
          log.observeSupervisor?.({ runDeadline: window.runDeadline, attestationCutoff: window.attestationCutoff,
            windowAt: at, monotonicAt })
          observeLogs = createLogObservation({ group, leaseId, start, startupDeadline: window.attestationCutoff,
            monotonic, windowMode: runningAnchorMode })
        }
        if (log.observeSupervisor) {
          const phase = recordedExpiry !== undefined ? 'ready' : instance?.state === 'downloading' ? 'downloading' :
            ['creating', 'running'].includes(instance?.state) ? 'initializing' : 'allocating'
          log.observeSupervisor({ phase })
        }
        if (!step5 && instance) {
          const id = instance.instance_id ?? instance.id
          const machine = instance.machine_id
          if ((seenInstance && seenInstance !== id) || (seenMachine && seenMachine !== machine)) throw drift('bound_instance_changed')
          seenInstance = id
          seenMachine ??= machine
        } else if (!step5 && seenInstance) throw drift('bound_instance_changed')
        if (bound && (running?.instanceId !== bound.instanceId || running.machineId !== bound.machineId)) {
          throw drift('bound_instance_changed')
        }
        if (!bound && running) {
          bound = Object.freeze({ ...logBinding, ...running, ...(step5 && {
            attestationCutoff: runningWindow.attestationCutoff, runDeadline: runningWindow.runDeadline,
          }) })
          evidence.instance_id = running.instanceId
          evidence.machine_id = running.machineId
        }
      }
      const checkLogs = async signal => {
        try {
          const items = await readLogItems(request, { group, from: logsFrom, end: now(), signal })
          return observeLogs(items, bound)
        } catch (error) {
          if (!interrupt.signal.aborted) note('log_drift')
          if (error.message === 'log_attestation_denied') throw operatorApproved ? observedDrift : invalidLogEvidence
          throw error
        }
      }
      while (!interrupt.signal.aborted && remainingRun() > 0) {
        if (log.shouldStop?.()) return 'desktop-stopped'
        const polledAt = monotonic()
        if (!approvedKey && startupRemaining() <= 0) return 'startup-deadline'
        pollEvidence = { at: now(), branch: 'ok', instanceSubstate: 'unobserved' }
        evidence.attestationPolls.push(pollEvidence)
        const signal = within(approvedKey ? remainingRun() : startupRemaining())
        await checkInventory(signal)
        if (step5 && remainingRun() <= 0) break
        if (step5 && !approvedKey && startupRemaining() <= 0) return 'startup-deadline'
        if (bound && monotonic() >= nextLog) {
          const candidate = await checkLogs(signal)
          nextLog = monotonic() + logInterval
          if (step5 && !approvedKey && startupRemaining() <= 0) return 'startup-deadline'
          if (candidate && !approvedKey) {
            const approvalBudget = Math.min(log.approvalTimeoutMs, startupRemaining() - 15_000)
            if (approvalBudget <= 0) return 'operator-approval'
            const approvalEnds = monotonic() + approvalBudget
            try {
              await requireOperator({ binding: bound, group, keySha256: candidate, output, prompt: log.prompt,
                signal: within(approvalBudget), approvalBudget, approvalDeadline: now() + approvalBudget })
              if (monotonic() >= approvalEnds || startupRemaining() <= 0) throw Error('approval window')
            } catch { return 'operator-approval' }
            operatorApproved = true
            const confirm = within(startupRemaining())
            const prepare = () => attestationCall(options => log.prepareGeneration(bound, options), confirm, startupRemaining())
            if (!step5) await prepare()
            await checkInventory(confirm)
            if (await checkLogs(confirm) !== candidate) throw drift('log_drift')
            if (step5) await prepare()
            nextLog = monotonic() + logInterval
            confirm.throwIfAborted()
            if (startupRemaining() <= 0 || await attestationCall(options => log.controller.approve(
              { binding: bound, keySha256: candidate }, options), confirm, startupRemaining()) !== true) return 'attestation-authorization'
            approvedKey = candidate
          } else if (approvedKey && candidate !== approvedKey) return driftResult('log_drift')
        }
        let boundary = startupRemaining()
        if (approvedKey) {
          let state
          try {
            state = await attestationCall(options => log.controller.enrollmentState(bound, options), signal, remainingRun())
          } catch (error) {
            if (!interrupt.signal.aborted) note('enrollment_row')
            throw error
          }
          if (!state || !['active','consumed'].includes(state.status)) return driftResult('enrollment_row')
          if (state.certificateExists === true) {
            const expiry = state.certificateExpiresAt
            if (state.status !== 'consumed' || state.certificateRevoked !== false ||
                !Number.isSafeInteger(expiry) || (step5 && expiry > runningWindow.runDeadline) ||
                (recordedExpiry !== undefined && expiry !== recordedExpiry)) {
              return driftResult('cert_state')
            }
            recordedExpiry = expiry
            log.observeSupervisor?.({ phase: 'ready' })
            const cause = hostDrift()
            if (cause) return driftResult(cause)
            if (step5 && log.verifiedResult?.(bound) === true) return 'verified-result'
            if (now() >= recordedExpiry) return step5 ? 'no-verified-result' : 'credential-expired'
          } else if (recordedExpiry !== undefined || state.certificateExists !== false ||
              state.certificateRevoked !== false || state.certificateExpiresAt !== null ||
              !Number.isSafeInteger(state.expiresAt)) return driftResult('cert_state')
          else if (now() >= state.expiresAt) return 'enrollment-deadline'
          boundary = recordedExpiry === undefined ? Math.min(state.expiresAt - now(), remainingRun()) : remainingRun()
        }
        const delay = Math.min(pollInterval - (monotonic() - polledAt), boundary)
        if (delay > 0) await wait(Math.ceil(delay), undefined, { signal: interrupt.signal })
      }
      const cause = hostDrift()
      if (cause && pollEvidence) return driftResult(cause)
      if (cause) { evidence.firstDriftCause ??= cause; return 'attestation-drift' }
      if (step5) {
        if (recordedExpiry === undefined) return 'deadline'
        // The host performed the final inventory fence at commit. A result can
        // land after the last poll and still be committed before D.
        return !interrupt.signal.aborted && log.verifiedResult?.(bound) === true
          ? 'verified-result' : 'no-verified-result'
      }
      return recordedExpiry !== undefined && !interrupt.signal.aborted ? 'captured' : 'deadline'
    }

    function logConfig() {
      // Trusted composition supplies the existing watchdog authority and generation registrar,
      // plus the migration 010 controller store. Both run and emergency use the same binding.
      const { syntheticOnly, syntheticPolicy, target, generationId, startupDeadline, deadline,
        controller, authority, prepareGeneration, prompt, approvalTimeoutMs = 30_000,
        setupDeadline, workerCeiling, inventoryDrifted, verifiedResult, step5ImageOverride, observeSupervisor,
        confirmPending, shouldStop, onRetired } = logAttestation ?? {}
      const approvalLimit = (profile === 'step4' || step5) ? 120_000 : 30_000
      assertSyntheticMode({ enrollmentMode, syntheticOnly, syntheticPolicy, target })
      if (step5 && ((step5ImageOverride !== undefined && !connection.allowTestLoopback) ||
          target.profile !== 'step5' || (target.image === step5Image() && /:0{64}$/.test(target.image)) ||
          target.windowMode !== runningAnchorMode || startupDeadline !== deadline ||
          !Number.isSafeInteger(setupDeadline) || setupDeadline !== deadline - step5Windows.hardCeilingMs + step5Windows.setupMs ||
          !Number.isSafeInteger(workerCeiling) || target.environment?.SLIPUP_PILOT_STARTUP_DEADLINE_MS !== String(workerCeiling) ||
          !Object.entries(approvedGroup(profile, undefined, step5ImageOverride))
            .every(([key, value]) => isDeepStrictEqual(target[key], value)) ||
          !['reserveRunningAnchor', 'latchRunningAnchor'].every(port => typeof controller?.[port] === 'function'))) throw Error('mode')
      if (!step5 && (target.profile === 'step5' || target.windowMode === runningAnchorMode)) throw Error('mode')
      if (target.group !== group || target.id !== groupId || !uuid.test(generationId ?? '') ||
          (profile === 'step4' && (target.profile !== profile ||
            target.environment?.SLIPUP_PILOT_STARTUP_DEADLINE_MS !== String(startupDeadline) ||
            !Object.entries(approvedGroup(profile)).every(([key, value]) => isDeepStrictEqual(target[key], value)))) ||
          (profile === 'step3' && target.profile === 'step4') ||
          !Number.isSafeInteger(deadline) || !Number.isSafeInteger(startupDeadline) || startupDeadline > deadline ||
          !Number.isSafeInteger(target.hourlyMicros) || target.hourlyMicros < 1 || target.hourlyMicros > 200_000 ||
          !['reserve','approve','close','enrollmentState'].every(port => typeof controller?.[port] === 'function') ||
          !['claimOneShotStart','supervisionIsCurrent'].every(port => typeof authority?.[port] === 'function') ||
          typeof prepareGeneration !== 'function' || (prompt !== undefined && typeof prompt !== 'function') ||
          !Number.isInteger(approvalTimeoutMs) || approvalTimeoutMs < 1 || approvalTimeoutMs > approvalLimit) throw Error('mode')
      return { profile: structuredClone(target), generationId, startupDeadline, deadline,
        controller, authority, prepareGeneration, prompt, approvalTimeoutMs, setupDeadline, inventoryDrifted,
        verifiedResult, observeSupervisor, confirmPending, shouldStop, onRetired }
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
          query: `resource.type = "container" and resource.labels.project_name = "${pilotSetting('saladProject')}" and resource.labels.container_group_name = "${group}"`,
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
    output(`FAIL ${label} stage=${stage} http=${httpStatus(error)}`)
    // Print the fallback whenever the group may exist in a started state (any stage after preflight).
    if (retiring || (!deferStopFallback && (!run || !['setup', 'preflight'].includes(stage)))) output(fallback)
    return 1
  }
}

class TargetMismatch extends Error {}

function inventoryFailure(error, signal) {
  if (error instanceof TargetMismatch) return 'profile_mismatch'
  return error?.name === 'TimeoutError' || signal?.reason?.name === 'TimeoutError'
    ? 'inventory_timeout' : 'inventory_read_error'
}

async function runCli(args, { readSecret = readDpapiSecret, run = supervise, output = console.log,
  logAttestation, compose } = {}) {
  let profile = 'step3'
  try {
    const [action, group, groupId, leaseId, minutes, privateFile, publicFile, outDir, flag, record, ...options] = args
    const profileIndex = options.indexOf('--profile')
    if (profileIndex >= 0) {
      const [, selected] = options.splice(profileIndex, 2)
      if (!['step4', 'step5'].includes(selected)) throw Error('usage')
      profile = selected
    }
    const [modeFlag] = options
    const input = { action, group, groupId, leaseId, maxMinutes: Number(minutes) }
    if (options.length > 1 || (options.length === 1 && modeFlag !== '--log-attested-synthetic') ||
        !/^\d+$/.test(minutes) || flag !== '--watchdog-dpapi' || !record || !outDir) throw Error('usage')
    if (profile !== 'step3') input.profile = profile
    validate(input)
    if (profile !== 'step3' && action === 'run' && !modeFlag) throw Error('usage')
    const checkConfig = config => assertSyntheticMode({ enrollmentMode: mode, syntheticOnly: config?.syntheticOnly,
      syntheticPolicy: config?.syntheticPolicy, target: config?.target })
    if (modeFlag && !compose) checkConfig(logAttestation)
    const readKey = file => profile !== 'step3' && action === 'emergency-stop' ? readFile(file).catch(() => null) : readFile(file)
    const [privateKey, publicKey] = await Promise.all([readKey(privateFile), readKey(publicFile)])
    const key = readSecret(record, 'salad-pilot-watchdog-member.dpapi')
    const invocation = { ...input, privateKey, publicKey, key, outDir, output }
    if (modeFlag) {
      const execute = async config => {
        if (compose) try { checkConfig(config) } catch (error) { throw setupFailure('SUPERVISOR_CONFIG', error) }
        return await run({ ...invocation, enrollmentMode: mode, logAttestation: config })
      }
      return compose ? await compose(invocation, execute) : await execute(logAttestation)
    }
    return await run(invocation)
  } catch (error) {
    // Fixed enum only (attempt 3 diagnosis): never messages, paths, tokens or hashes.
    const reason = setupReasons.has(error?.setupReason) ? error.setupReason : 'OTHER'
    output(`FAIL ${profile === 'step5' ? 'SALAD_STEP5' : profile === 'step4' ? 'SALAD_STEP4' : 'SALAD_STEP3'} stage=setup http=0 reason=${reason}`)
    return 1
  }
}

const setupReasons = new Set(['TOKEN_INPUT', 'EMERGENCY', 'INTERRUPTED', 'RUN_BINDING', 'SALAD_CONFIG',
  'CONTROL_HOST', 'SUPERVISOR_CONFIG', 'OTHER'])

/** Tag an error with a setup reason once (the first, innermost boundary wins). */
function setupFailure(reason, error) {
  if (!setupReasons.has(reason)) throw Error('setup reason')
  const tagged = error instanceof Error ? error : Error('setup')
  if (!setupReasons.has(tagged.setupReason)) tagged.setupReason = reason
  return tagged
}

if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code })

module.exports = { supervise, runCli, createSaladEnrollmentInventory, inventoryFailure, setupFailure, setupReasons }
