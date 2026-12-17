'use strict'

const { spawn } = require('node:child_process')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pilotTls, runCli } = require('./pilot-step4-control-host.cjs')
const { runCli: createGroup } = require('./salad-pilot-group.cjs')
const { runCli: runSupervisor } = require('./salad-step3-supervisor.cjs')
const { listenStep6Session } = require('../../netlify/lib/cloud-ai/step6-desktop.cjs')
const { step5Admission, step5Windows } = require('../../netlify/lib/cloud-ai/provider/log-attestation.cjs')
const { recoverReceipt } = require('./step6-receipt-recovery.cjs')
const { uuid } = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')

async function runStep6([action, directory, ...args]) {
  if (action === 'prepare') return runCli([action, directory, ...args], { profile: 'step6' })
  if (action === 'recover-receipt') {
    if (!await recoverReceipt(join(resolve(directory), 'step6-media'))) throw Error('No committed receipt to recover')
    console.log('PASS STEP6_RECEIPT_RECOVERED')
    return 0
  }
  if (action !== 'run-all') throw Error('Step 6 must create and run with the live desktop session')
  const root = resolve(directory)
  const [openssl, guardScript, dev] = args
  const paramsFile = join(root, 'params.json')
  const params = JSON.parse(readFileSync(paramsFile, 'utf8'))
  step5Admission(params, Date.now())
  if (params.profile !== 'step6' || ['group-id.txt', 'run-admission.json', 'emergency-requested']
    .some(name => existsSync(join(root, name)))) throw Error('step6 run state')
  const tls = pilotTls(params.tlsDir, params.caPem)
  const cleanup = []
  const interrupt = new AbortController()
  const cancel = () => interrupt.abort()
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  let groupId, guard, guardArmed = false
  const watchdog = join(dev, 'salad-pilot-watchdog-member.dpapi')
  const supervisor = (operation, out) => [operation, params.group, groupId, params.leaseId,
    String(step5Windows.hardCeilingMs / 60_000), join(root, 'retirement-private.pem'),
    join(root, 'retirement-public.pem'), join(root, out), '--watchdog-dpapi', watchdog, '--profile', 'step5']
  try {
    const session = await listenStep6Session({ tls, directory: root, deadline: params.admissionExpiresAt,
      clientDeadline: params.admissionExpiresAt + step5Windows.hardCeilingMs + 600_000, cleanup })
    const confirmed = () => !interrupt.signal.aborted && session.pending.confirmed()
    console.log('PASS STEP6_DESKTOP_PENDING_LISTENER')
    console.log('Desktop session file ' + join(root, 'desktop-session.json'))
    while (!confirmed() && !interrupt.signal.aborted && session.pending.active()) {
      await delay(100)
    }
    if (!confirmed()) return 1
    const management = ['--management-dpapi', join(dev, 'salad-pilot-api-key.dpapi')]
    const output = line => {
      if (line.startsWith('GROUP_ID ') && uuid.test(line.slice(9))) groupId = line.slice(9)
      console.log(line)
    }
    const status = await createGroup(['create', params.group, paramsFile, '--profile', 'step5', '--reader-dpapi',
      join(dev, 'ghcr-salad-pilot-reader.dpapi'), ...management], { confirmPending: confirmed, output })
    const verifiedCreate = status === 0 && !!groupId
    // Forward lookup output, including the manual-check alert, without granting admission.
    if (!groupId) {
      try {
        await createGroup(['lookup', params.group, ...management], { output })
      } catch {
        output('ALERT SALAD_STEP6_CLEANUP_LOOKUP_FAILED manual-check')
      }
    }
    if (groupId) writeFileSync(join(root, 'group-id.txt'), groupId + '\n', { flag: 'wx', mode: 0o600 })
    if (!verifiedCreate || !confirmed()) return 1
    const admission = step5Admission(params, Date.now())
    writeFileSync(join(root, 'run-admission.json'), JSON.stringify(admission) + '\n', { flag: 'wx', mode: 0o600 })
    session.pending.observe({ admissionDeadline: admission.deadline })
    mkdirSync(join(root, 'run'), { mode: 0o700 })
    guard = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'RemoteSigned', '-File', guardScript,
      '-Phase', 'Guard', '-Step6'], { windowsHide: true, stdio: 'ignore' })
    let guardError
    guard.once('error', error => { guardError = error })
    for (let i = 0; i < 50; i++) {
      if (guardError || guard.exitCode !== null || !confirmed()) break
      if (existsSync(join(root, 'guard-heartbeat'))) { guardArmed = true; break }
      await delay(200)
    }
    if (!guardArmed) return 1
    const result = await runCli(['run', root, openssl, ...supervisor('run', 'run'), '--log-attested-synthetic'],
      { profile: 'step6', desktopSession: session, onVerifiedRetirement: () => guard.kill() })
    if (result === 0) guard.kill()
    return result
  } finally {
    process.removeListener('SIGINT', cancel)
    process.removeListener('SIGTERM', cancel)
    if (groupId && !guardArmed) {
      try {
        guard?.kill()
        mkdirSync(join(root, 'emergency'), { recursive: true, mode: 0o700 })
        if (await runSupervisor(supervisor('emergency-stop', 'emergency')) !== 0) {
          console.error('ALERT SALAD_STEP6_EMERGENCY_CLEANUP_UNCONFIRMED manual-check')
        }
      } catch {
        console.error('ALERT SALAD_STEP6_EMERGENCY_CLEANUP_UNCONFIRMED manual-check')
      }
    }
    for (const close of cleanup.reverse()) await close()
  }
}

if (require.main === module) {
  runStep6(process.argv.slice(2)).then(code => { process.exitCode = code }).catch(() => {
    console.error('FAIL SALAD_STEP6_CONTROL_HOST')
    process.exitCode = 1
  })
}
