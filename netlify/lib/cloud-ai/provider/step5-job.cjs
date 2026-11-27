'use strict'

const { createHash, randomUUID } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { mkdirSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, unlinkSync } = require('node:fs')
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
const denied = () => Error('step5_job_denied')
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

function privateMedia(root) {
  const directory = join(root, 'step5-media')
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
function createStep5Job({ root, syntheticPolicy, readInventory, lookup, readExecutionLogs, group,
  now = Date.now, monotonic = () => performance.now() }) {
  if (!isSyntheticPilotPolicy(syntheticPolicy) ||
      ![readInventory, lookup, readExecutionLogs].every(fn => typeof fn === 'function')) throw denied()
  syntheticPolicy.assertFixture(fixture.owner, referenceSha256, fixture.promptDigest)
  const reference = readFileSync(join(__dirname, '../../../../tools/gpu-smoke/reference.espeak-ng.wav'))
  inspectWav(reference, { reference: true })
  if (digest(reference) !== referenceSha256) throw denied()
  const directory = privateMedia(root)
  let slot
  let committed
  let upload

  function authorizeBinding(worker, signal) {
    signal.throwIfAborted()
    if (!slot || worker?.id !== slot.workerId || worker.hostGeneration !== slot.binding.generationId ||
        (slot.pin && worker.credentialPin !== slot.pin) || now() >= slot.assignment.deadline ||
        monotonic() >= slot.monotonicDeadline || now() >= worker.expiresAt || committed) throw denied()
    return slot
  }

  async function authorize(worker, signal) {
    const current = authorizeBinding(worker, signal)
    const credential = await lookup(worker.credentialPin, { signal })
    if (credential?.revoked !== false || credential.id !== worker.id ||
        credential.hostGeneration !== worker.hostGeneration || credential.podId !== current.binding.instanceId ||
        credential.expiresAt <= now()) throw denied()
    // Inventory is the final remote check before handing out media or committing it.
    await readInventory({ signal })
    return authorizeBinding(worker, signal)
  }

  return {
    bind(binding, workerId) {
      if (slot || !Number.isSafeInteger(binding.runDeadline) || binding.runDeadline <= now() ||
          binding.runDeadline > binding.deadline) throw denied()
      slot = { binding: Object.freeze({ ...binding }), workerId, epoch: randomUUID(),
        monotonicDeadline: monotonic() + (binding.runDeadline - now()),
        assignment: Object.freeze({ jobId: randomUUID(), executionId: randomUUID(), ...fixture,
          text, refText, generationId: binding.generationId, leaseId: binding.leaseId, deadline: binding.runDeadline }) }
    },
    verified(binding) {
      return Boolean(committed && bindingFields.every(field => binding?.[field] === committed[field]))
    },
    authorizeUpload({ worker, executionId, metadata, signal }) {
      if (slot?.referenceAt === undefined || slot.assignment.executionId !== executionId || upload ||
          metadata?.generationId !== slot.assignment.generationId || metadata?.leaseId !== slot.assignment.leaseId ||
          typeof metadata.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadata.sha256)) throw denied()
      authorizeBinding(worker, signal)
      upload = signal
      return () => { if (upload === signal) upload = undefined }
    },
    async handleWorker({ worker, operation, executionId, metadata, bytes, signal }) {
      const current = operation === 'result' ? authorizeBinding(worker, signal) : await authorize(worker, signal)
      const { assignment, binding } = current
      if (operation === 'assignment') {
        if (current.pin) return null
        current.pin = worker.credentialPin
        return assignment
      }
      if (!current.pin || executionId !== assignment.executionId) throw denied()
      if (operation === 'reference') {
        if (current.referenceAt !== undefined) throw denied()
        current.referenceAt = now()
        return Buffer.from(reference)
      }
      if (operation !== 'result' || upload !== signal) throw denied()
      const media = inspectWav(bytes)
      const sha256 = digest(bytes)
      if (sha256 !== metadata.sha256 || media.durationMs < 300 || media.durationMs > 30_000) throw denied()
      const evidence = { jobId: assignment.jobId, executionId, workerId: worker.id,
        hostGeneration: worker.hostGeneration, epoch: current.epoch, state: 'succeeded', resultHash: sha256 }
      let observation
      const verifyTermination = createSyntheticExitVerifier(async () => {
        const end = now()
        const logs = await readExecutionLogs({ group, from: current.referenceAt, end, signal })
        observation = processExit(logs, { group, binding, from: current.referenceAt, end, media })
        if (!observation) return null
        // Only the host can consume the one-shot execution fence.
        return { ...evidence, kind: 'synthetic-direct-process-v1', exited: true,
          exitCode: 0, launchFenced: true, receiptId: randomUUID() }
      })
      const termination = await verifyTermination(evidence, { signal })
      if (!termination) return { pending: true }
      await authorize(worker, signal)
      const receipt = { ...Object.fromEntries(bindingFields.map(field => [field, binding[field]])),
        jobId: assignment.jobId, executionId, ...termination, sha256, ...media,
        referenceBytes: reference.length, referenceSha256, referenceAt: current.referenceAt,
        ...observation, acceptedAt: now() }
      const receiptPath = join(directory, 'receipt.json')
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
    },
  }
}

// The approved synthetic orchestrator emits generated only after its child
// exited successfully. Obtain that status via trusted inventory logs, separately
// from the upload, and accept only the one matching stdout event in this slot.
function processExit(items, { group, binding, from, end, media }) {
  const observations = new Map()
  for (const item of items) {
    const labels = item?.resource?.labels
    const status = item?.json_log
    if (item?.resource?.type !== 'container' || labels?.project_name !== 'default' ||
        labels.container_group_name !== group || (labels.stream !== undefined && labels.stream !== 'stdout') || status?.rehearsal !== 'generated') continue
    const generatedAt = Date.parse(item.time)
    const receivedAt = Date.parse(item.receive_time)
    if (generatedAt < from) continue
    if (!Number.isFinite(generatedAt) || !Number.isFinite(receivedAt) || receivedAt < generatedAt - logReceiveSkewMs ||
        receivedAt > end || receivedAt >= binding.runDeadline || item.text_log !== undefined ||
        labels.instance_id !== binding.instanceId || labels.machine_id !== binding.machineId ||
        Object.keys(status).length !== 3 || !Number.isFinite(status.duration_s) ||
        Math.abs(status.duration_s * 1000 - media.durationMs) > 1 ||
        !Number.isFinite(status.gen_seconds) || status.gen_seconds < 0 ||
        status.gen_seconds * 1000 > generatedAt - from + 1000) throw denied()
    observations.set(JSON.stringify([item.time, item.receive_time, status.duration_s, status.gen_seconds]),
      { generatedAt, observedAt: receivedAt, generationSeconds: status.gen_seconds })
  }
  if (observations.size > 1) throw denied()
  return observations.values().next().value
}

module.exports = { createStep5Job, fixture }
