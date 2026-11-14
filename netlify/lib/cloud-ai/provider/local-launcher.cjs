'use strict'

const { spawn } = require('node:child_process')
const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { error } = require('./protocol.cjs')
const { digest } = require('./profile.cjs')

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const windowsHelper = path.join(__dirname, 'windows-job-launch.py')

// Windows synthetic fixture. Only accept trusted binaries and a protected
// registry. The evidence key never crosses into the job helper or worker.
function createLocalLauncher({ directory, executable, args = [], authorize, python, evidenceKey, launcherId }) {
  if (process.platform !== 'win32' || ![directory, executable, python].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
      typeof authorize !== 'function' || !Buffer.isBuffer(evidenceKey) || evidenceKey.length !== 32 || !uuid(launcherId)) {
    throw error('controller_configuration')
  }
  const credential = Buffer.from(evidenceKey)
  const commandArgs = [...args]
  const active = new Map()
  const file = (b, suffix) => path.join(directory, b.executionId + '.' + suffix)
  const mac = (kind, row) => createHmac('sha256', credential).update(JSON.stringify([kind, row])).digest()

  function record(b, kind, row) {
    const fd = fs.openSync(file(b, kind), 'wx', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify({ row, signature: mac(kind, row).toString('hex') }))
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
  }

  function read(b, kind) {
    let raw
    try {
      const fd = fs.openSync(file(b, kind), 'r')
      try {
        const buffer = Buffer.alloc(8193)
        const size = fs.readSync(fd, buffer, 0, buffer.length)
        if (size === buffer.length) throw error('controller_registry_unavailable')
        raw = buffer.toString('utf8', 0, size)
      } finally { fs.closeSync(fd) }
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw e
    }
    try {
      const { row, signature } = JSON.parse(raw)
      if (row.launcherId !== launcherId || !sha256(signature) ||
          !timingSafeEqual(mac(kind, row), Buffer.from(signature, 'hex'))) throw Error()
      return row
    } catch { throw error('controller_registry_unavailable') }
  }

  function matches(row, b) { return row && Object.keys(b).every(k => row[k] === b[k]) }

  async function authorized(operation, binding) {
    const {jobId, executionId, workerId, epoch} = binding
    const b = {jobId, executionId, workerId, epoch, launcherId}
    if (![jobId, executionId, workerId, epoch].every(uuid) || jobId === executionId) throw error('controller_invalid_request')
    if (await authorize(operation, {...binding, ...b}) !== true) throw error('controller_authentication')
    return b
  }

  function evidence(b, intent) {
    if (intent.neverLaunched === true) return intent
    const exited = read(b, 'exit')
    return matches(exited, b) && exited.attemptId === intent.attemptId && exited.fingerprint === intent.fingerprint
      ? exited : null
  }

  function requestStop(b, intent) {
    try { record(b, 'stop', {...b, attemptId: intent.attemptId}) }
    catch (e) {
      if (e.code !== 'EEXIST') throw e
      if (!matches(read(b, 'stop'), {...b, attemptId: intent.attemptId})) throw error('controller_registry_unavailable')
    }
  }

  return Object.freeze({
    async launch(binding) {
      const b = await authorized('launch', binding)
      const remaining = binding.deadline - Date.now()
      if (binding.signal?.aborted || !Number.isSafeInteger(binding.deadline) || remaining <= 0 || remaining > 2147480000 ||
          !sha256(binding.fingerprint) || !Buffer.isBuffer(binding.input) || binding.input.length > 4096) {
        throw error('controller_invalid_request')
      }
      const intent = {...b, attemptId: randomUUID(), fingerprint: binding.fingerprint}
      try { record(b, 'intent', intent) }
      catch (e) { if (e.code === 'EEXIST') throw error('controller_duplicate_execution'); throw e }

      const proc = spawn(python, ['-I', '-B', windowsHelper, file(b, 'stop'), String(binding.deadline), executable, ...commandArgs],
        {cwd: directory, env: {SystemRoot: process.env.SystemRoot}, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']})
      const parts = [], control = []
      let size = 0, controlSize = 0, stopped = false
      const stop = () => {
        stopped = true
        try { requestStop(b, intent) } catch { proc.kill() }
      }
      const deadline = setTimeout(stop, remaining)
      const hardStop = setTimeout(() => proc.kill(), remaining + 3000)
      deadline.unref()
      hardStop.unref()
      const promise = new Promise((resolve, reject) => {
        proc.stdout.on('data', chunk => {
          size += chunk.length
          if (size > 12 * 1024 * 1024) stop()
          else parts.push(chunk)
        })
        proc.stderr.on('data', chunk => {
          controlSize += chunk.length
          if (controlSize > 4096) stop()
          else control.push(chunk)
        })
        proc.stdin.on('error', () => {})
        proc.once('error', () => {})
        proc.once('close', code => {
          clearTimeout(deadline)
          clearTimeout(hardStop)
          binding.signal?.removeEventListener('abort', stop)
          try {
            if (code !== 0 || controlSize > 4096) throw error('controller_termination_unverified')
            const result = JSON.parse(Buffer.concat(control).toString('utf8'))
            const ran = ['exited', 'stopped', 'descendants_stopped'].includes(result.outcome) &&
              Number.isInteger(result.pid) && result.pid > 0 && /^\d+$/.test(result.created) &&
              Number.isInteger(result.exitCode) && Number.isInteger(result.members) && result.members > 0 && result.active === 0
            if (!ran && result.outcome !== 'stopped_before_start') throw error('controller_termination_unverified')
            const wav = ran && result.outcome === 'exited' && result.exitCode === 0 && !stopped &&
              Date.now() < binding.deadline && !fs.existsSync(file(b, 'stop')) ? Buffer.concat(parts) : null
            const exit = {...intent, ...result, receiptId: randomUUID(), resultHash: wav && digest(wav)}
            record(b, 'exit', exit)
            resolve({ exitCode: wav ? 0 : result.exitCode || 125, wav })
          } catch { reject(error('controller_termination_unverified')) }
          finally { active.delete(b.executionId) }
        })
      })
      active.set(b.executionId, {stop, promise})
      binding.signal?.addEventListener('abort', stop, {once: true})
      if (binding.signal?.aborted) stop()
      proc.stdin.end(binding.input)
      return promise
    },
    async stopAndFence(binding) {
      const b = await authorized('fence', binding)
      let intent = read(b, 'intent')
      if (!intent) {
        try { record(b, 'intent', {...b, neverLaunched: true, receiptId: randomUUID()}) }
        catch (e) { if (e.code !== 'EEXIST') throw e }
        intent = read(b, 'intent')
      }
      if (!matches(intent, b)) throw error('controller_stale_authorization')
      let observed = evidence(b, intent)
      if (!observed) {
        requestStop(b, intent)
        const live = active.get(b.executionId)
        if (live) {
          live.stop()
          await live.promise.catch(() => {})
          observed = evidence(b, intent)
        }
      }
      return {...b, exited: !!observed, fenced: !!observed, receiptId: observed?.receiptId,
        resultHash: observed?.resultHash ?? null}
    },
    async verifyTermination(binding) {
      const b = await authorized('verify', binding)
      const intent = read(b, 'intent')
      const observed = matches(intent, b) && evidence(b, intent)
      if (!observed || !uuid(observed.receiptId)) return false
      if (binding.state === 'succeeded' && (!sha256(binding.resultHash) || observed.resultHash !== binding.resultHash)) return false
      return {receiptId: observed.receiptId}
    },
  })
}

module.exports = { createLocalLauncher }
