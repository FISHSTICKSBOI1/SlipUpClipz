'use strict'

const { pilotSetting } = require('../pilot-config.cjs')

const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { appendFileSync, mkdirSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, unlinkSync,
  renameSync, rmSync } = require('node:fs')
const { join } = require('node:path')
const { inspectWav } = require('../wav.cjs')
const { requestDigest } = require('../references.cjs')
const { createSyntheticExitVerifier, isSyntheticPilotPolicy } = require('../synthetic-pilot-policy.cjs')

const { logReceiveSkewMs } = require('./log-attestation.cjs')

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const referenceSha256 = 'af348bcbf8bb7918564b44632418cbc83b7095c036ef57ad88a7767cd7676938'
const text = 'The lantern is ready.'
const refText = 'The little paper boat sailed across the quiet pond.'
const fixture = Object.freeze({ owner: 'pilot_' + referenceSha256, referenceSha256,
  promptDigest: requestDigest({ text, refText }) })
class JobDenial extends Error {
  constructor(reason) {
    super('step5_job_denied')
    this.reason = reason
  }
}
const denied = reason => new JobDenial(reason)
const bindingFields = ['generationId', 'leaseId', 'instanceId', 'machineId', 'runDeadline']

function writeExclusive(path, bytes) {
  let unlinkAfterClose = false
  const fd = openSync(path, 'wx', 0o600)
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } catch (error) {
    unlinkAfterClose = true
    throw error
  } finally {
    closeSync(fd)
    if (unlinkAfterClose) unlinkSync(path)
  }
}

function privateMedia(root, name) {
  const directory = join(root, name)
  mkdirSync(directory, { mode: 0o700 })
  if (process.platform === 'win32') {
    // Replace inherited ACLs before writing any media. Pass the path as data.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference='Stop'",
      '$acl = New-Object Security.AccessControl.DirectorySecurity',
      '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
      '$acl.SetAccessRuleProtection($true,$false)',
      "$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))",
      '([IO.DirectoryInfo]::new($env:SLIPUP_STEP5_MEDIA_ACL)).SetAccessControl($acl)',
    ].join('\n')], { env: { ...process.env, SLIPUP_STEP5_MEDIA_ACL: directory },
      stdio: 'ignore', windowsHide: true, timeout: 5000 })
  }
  return directory
}

// One disposable execution. The durable success marker is written only after
// independent verification. A failed/restarted process never resumes the slot.
function createJobSlot({ root, syntheticPolicy, readInventory, lookup, readExecutionLogs, group,
  now = Date.now, monotonic = () => performance.now() }, bridge) {
  if (!isSyntheticPilotPolicy(syntheticPolicy) ||
      ![readInventory, lookup, readExecutionLogs].every(fn => typeof fn === 'function')) throw denied()
  syntheticPolicy.assertFixture(fixture.owner, referenceSha256, fixture.promptDigest)
  const reference = readFileSync(join(__dirname, '../../../../tools/gpu-smoke/reference.espeak-ng.wav'))
  inspectWav(reference, { reference: true })
  if (digest(reference) !== referenceSha256) throw denied()
  const directory = privateMedia(root, bridge ? 'step6-media' : 'step5-media')
  let slot
  let committed
  let upload
  let handledUpload
  let lastDenialReason

  function recordDenial(error, fallback) {
    const reason = error instanceof JobDenial ? error.reason ?? fallback : fallback
    lastDenialReason = reason
    // Use the host-issued ID even when the request supplied an invalid ID.
    try {
      appendFileSync(join(directory, 'result-denials.jsonl'), JSON.stringify({
        reason, time: new Date(now()).toISOString(), executionId: slot?.assignment?.executionId ?? null,
      }) + '\n', { mode: 0o600 })
    } catch {
      // Preserve the denial and the supervisor signal if evidence storage fails.
    }
    return denied(reason)
  }

  function authorizeBinding(worker, signal) {
    if (signal.aborted) throw denied('authorize_binding')
    if (!slot || worker?.id !== slot.workerId || worker.hostGeneration !== slot.binding.generationId ||
        (slot.pin && worker.credentialPin !== slot.pin) || now() >= (slot.assignment?.deadline ?? slot.binding.runDeadline) ||
        (bridge && !bridge.isOpen()) ||
        monotonic() >= slot.monotonicDeadline || now() >= worker.expiresAt || committed) throw denied('authorize_binding')
    return slot
  }

  async function authorize(worker, signal) {
    const current = authorizeBinding(worker, signal)
    let credential
    try { credential = await lookup(worker.credentialPin, { signal }) }
    catch { throw denied('authorize_credential') }
    if (credential?.revoked !== false || credential.id !== worker.id ||
        credential.hostGeneration !== worker.hostGeneration || credential.podId !== current.binding.instanceId ||
        credential.expiresAt <= now()) throw denied('authorize_credential')
    // Inventory is the final remote check before handing out media or committing it.
    try { await readInventory({ signal }) }
    catch { throw denied('authorize_inventory') }
    return authorizeBinding(worker, signal)
  }

  return {
    directory,
    bind(binding, workerId) {
      if (slot || !Number.isSafeInteger(binding.runDeadline) || binding.runDeadline <= now() ||
          binding.runDeadline > binding.deadline) throw denied()
      slot = { binding: Object.freeze({ ...binding }), workerId, epoch: randomUUID(),
        monotonicDeadline: monotonic() + (binding.runDeadline - now()),
        assignment: bridge ? undefined : makeAssignment(binding, { jobId: randomUUID(), executionId: randomUUID() }) }
    },
    verified(binding) {
      return Boolean(committed && bindingFields.every(field => binding?.[field] === committed[field]))
    },
    lastDenialReason: () => lastDenialReason,
    authorizeUpload({ worker, executionId, metadata, signal }) {
      try {
        if (slot?.referenceAt === undefined || slot.assignment.executionId !== executionId || upload ||
            metadata?.generationId !== slot.assignment.generationId || metadata?.leaseId !== slot.assignment.leaseId) throw denied()
        if (typeof metadata.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.sha256)) throw denied('sha_mismatch')
        authorizeBinding(worker, signal)
        upload = signal
        return () => {
          if (upload === signal) upload = undefined
          if (bridge && handledUpload !== signal) bridge.fail(recordDenial(null, 'write_failed'))
          if (handledUpload === signal) handledUpload = undefined
        }
      } catch (error) {
        const denial = recordDenial(error, 'authorize_binding')
        if (bridge && !upload && !committed && slot?.assignment?.executionId === executionId &&
            slot.pin === worker.credentialPin && slot.workerId === worker.id) bridge.fail(denial)
        throw denial
      }
    },
    async handleWorker({ worker, operation, executionId, metadata, bytes, signal }) {
      if (operation === 'result') {
        if (bridge) handledUpload = signal
        try { return await receiveResult({ worker, executionId, metadata, bytes, signal }) }
        catch (error) {
          const denial = recordDenial(error, 'write_failed')
          bridge?.fail(denial)
          throw denial
        }
      }
      const current = await authorize(worker, signal)
      if (operation === 'assignment') {
        if (current.pin || current.claiming) return null
        if (bridge) {
          current.claiming = true
          try {
            const request = await bridge.claim(signal)
            if (!request) return null
            await authorize(worker, signal)
            if (!bridge.canAssign()) throw denied('assignment_cutoff')
            current.assignment = makeAssignment(current.binding, request)
          } catch (error) {
            bridge.fail(error)
            throw error
          } finally { current.claiming = false }
        }
        current.pin = worker.credentialPin
        return current.assignment
      }
      const { assignment } = current
      if (!current.pin || executionId !== assignment.executionId) throw denied()
      if (operation === 'reference') {
        if (!bridge) {
          if (current.referenceAt !== undefined) throw denied()
          current.referenceAt = now()
          return Buffer.from(reference)
        }
        if (current.referenceAt !== undefined || current.consumingReference) throw denied()
        current.consumingReference = true
        try {
          await bridge.consumeReference(signal)
          authorizeBinding(worker, signal)
          current.referenceAt = now()
          return Buffer.from(reference)
        } catch (error) {
          bridge?.fail(error)
          throw error
        } finally { current.consumingReference = false }
      }
      throw denied()
    },
  }

  function makeAssignment(binding, { jobId, executionId, deadline = binding.runDeadline }) {
    return Object.freeze({ jobId, executionId, ...fixture, text, refText, generationId: binding.generationId,
      leaseId: binding.leaseId, deadline: Math.min(deadline, binding.runDeadline) })
  }

  async function receiveResult({ worker, executionId, metadata, bytes, signal }) {
    const current = authorizeBinding(worker, signal)
    const { assignment, binding } = current
    if (!current.pin || executionId !== assignment.executionId || upload !== signal) throw denied('authorize_binding')
    let media
    try { media = inspectWav(bytes) }
    catch { throw denied('wav_invalid') }
    const sha256 = digest(bytes)
    if (sha256 !== metadata.sha256) throw denied('sha_mismatch')
    if (media.durationMs < 300 || media.durationMs > 30_000) throw denied('wav_invalid')
    const evidence = { jobId: assignment.jobId, executionId, workerId: worker.id,
      hostGeneration: worker.hostGeneration, epoch: current.epoch, state: 'succeeded', resultHash: sha256 }
    let observation
    const verifyTermination = createSyntheticExitVerifier(async () => {
      const end = now()
      let logs
      try { logs = await readExecutionLogs({ group, from: current.referenceAt, end, signal }) }
      catch { throw denied(signal.aborted ? 'authorize_binding' : 'exit_shape') }
      observation = processExit(logs, { group, binding, from: current.referenceAt, end, media })
      if (!observation) return null
      // Only the host can consume the one-shot execution fence.
      return { ...evidence, kind: 'synthetic-direct-process-v1', exited: true,
        exitCode: 0, launchFenced: true, receiptId: randomUUID() }
    })
    const termination = await verifyTermination(evidence, { signal })
    if (signal.aborted) throw denied('authorize_binding')
    if (!termination) return { pending: true }
    await authorize(worker, signal)
    const receipt = { ...Object.fromEntries(bindingFields.map(field => [field, binding[field]])),
      jobId: assignment.jobId, executionId, ...termination, sha256, ...media,
      referenceBytes: reference.length, referenceSha256, referenceAt: current.referenceAt,
      ...observation, acceptedAt: now() }
    const receiptPath = join(directory, 'receipt.json')
    if (bridge) {
      const prepared = join(directory, 'receipt-prepared.json')
      writeExclusive(prepared, JSON.stringify(receipt) + '\n')
      try {
        await bridge.commit(bytes, receipt, signal)
      } catch (error) {
        if (!await recoverStep6Receipt(directory, bridge.capture)) throw error
      }
      committed = receipt
      await recoverStep6Receipt(directory, bridge.capture)
      return { received: true }
    }
    const wavPath = join(directory, 'result.wav')
    writeExclusive(wavPath, bytes)
    try {
      authorizeBinding(worker, signal)
      writeExclusive(receiptPath, JSON.stringify(receipt) + '\n')
      try { authorizeBinding(worker, signal) }
      catch (error) { unlinkSync(receiptPath); throw error }
    } catch (error) {
      unlinkSync(wavPath)
      throw error
    }
    committed = receipt
    return { received: true }
  }
}

async function recoverStep6Receipt(directory, readCapture) {
  const prepared = join(directory, 'receipt-prepared.json')
  const target = join(directory, 'receipt.json')
  let receipt
  try { receipt = JSON.parse(readFileSync(prepared, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
  const state = await readCapture(receipt.jobId)
  if (state?.status !== 'succeeded' || state.kind !== 'capture') {
    rmSync(target, { force: true })
    if (state?.kind === 'release') rmSync(prepared, { force: true })
    return false
  }
  const evidence = state.completion_evidence?.attestation
  if (state.execution_id !== receipt.executionId || evidence?.sha256 !== digest(JSON.stringify(receipt)) ||
      evidence.receiptId !== receipt.receiptId) throw denied('receipt_mismatch')
  const temp = join(directory, 'receipt-' + randomUUID() + '.tmp')
  try {
    writeExclusive(temp, JSON.stringify(receipt) + '\n')
    renameSync(temp, target)
  } finally { rmSync(temp, { force: true }) }
  rmSync(prepared, { force: true })
  return true
}

// The approved synthetic orchestrator emits generated only after its child
// exited successfully. Obtain that status via trusted inventory logs, separately
// from the upload, and accept only the one matching stdout event in this slot.
function processExit(items, { group, binding, from, end, media }) {
  if (!Array.isArray(items)) throw denied('exit_shape')
  const observations = new Map()
  for (const item of items) {
    const labels = item?.resource?.labels
    const status = item?.json_log
    if (item?.resource?.type !== 'container' || labels?.project_name !== pilotSetting('saladProject') ||
        labels.container_group_name !== group || (labels.stream !== undefined && labels.stream !== 'stdout') || status?.rehearsal !== 'generated') continue
    const generatedAt = Date.parse(item.time)
    const receivedAt = Date.parse(item.receive_time)
    if (generatedAt < from) continue
    if (!Number.isFinite(generatedAt) || !Number.isFinite(receivedAt) ||
        item.text_log !== undefined || Object.keys(status).length !== 3) throw denied('exit_shape')
    if (receivedAt < generatedAt - logReceiveSkewMs) throw denied('exit_time_order')
    if (receivedAt >= binding.runDeadline) throw denied('exit_run_deadline')
    if (receivedAt > end + logReceiveSkewMs) throw denied('exit_receive_late')
    if (labels.instance_id !== binding.instanceId || labels.machine_id !== binding.machineId) throw denied('exit_labels')
    if (!Number.isFinite(status.duration_s) ||
        Math.abs(status.duration_s * 1000 - media.durationMs) > 1) throw denied('exit_duration')
    if (!Number.isFinite(status.gen_seconds) || status.gen_seconds < 0 ||
        status.gen_seconds * 1000 > generatedAt - from + 1000) throw denied('exit_gen_time')
    observations.set(JSON.stringify([item.time, item.receive_time, status.duration_s, status.gen_seconds]),
      { generatedAt, observedAt: receivedAt, generationSeconds: status.gen_seconds })
  }
  if (observations.size > 1) throw denied('exit_duplicate')
  return observations.values().next().value
}

function createStep5Job(options) {
  const { directory, ...pilot } = createJobSlot(options)
  return pilot
}

module.exports = { createStep5Job, createStep6Slot: createJobSlot, fixture, recoverStep6Receipt }
