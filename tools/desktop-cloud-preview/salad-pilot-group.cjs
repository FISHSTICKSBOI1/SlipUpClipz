'use strict'

// Usage: node salad-pilot-group.cjs create|read GROUP APPROVED_PROBES_JSON

const { readFile } = require('node:fs/promises')
const readline = require('node:readline')
const {
  matchesSaladGroup, emptyStopped, groupName, uuid, gpu3090,
} = require('../../netlify/lib/cloud-ai/provider/salad-shared.cjs')

const organization = 'slipupclipz'
const project = 'default'
const origin = 'https://api.salad.com'
const image = 'ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f'
const command = ['/opt/qwen/venv/bin/python', '-B', '/opt/qwen/salad_host_preflight.py']
const probeNames = ['startup_probe', 'readiness_probe', 'liveness_probe']
const credential = /^[\x21-\x7e]{1,512}$/

async function maskedPrompt(label) {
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
  const collection = base + '/api/public/organizations/' + organization + '/projects/' + project + '/containers'
  const path = collection + '/' + group
  return async function request(method, suffix, expected, body) {
    const headers = { 'Salad-Api-Key': key, 'Cache-Control': 'no-cache, no-store' }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch((suffix === null ? collection : path + suffix), {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    })
    if (response.status === expected && expected === 200) return response.json()
    await response.body?.cancel()
    if (response.status !== expected) throw Object.assign(Error('Salad response'), { status: response.status })
  }
}

function exactGroup(record, group, id) {
  return record?.name === group && uuid.test(record.id ?? '') && (id === undefined || record.id === id) &&
    record.organization_name === organization && record.project_name === project
}

function approvedGroup(probes) {
  const approved = { image, command, gpuClass: gpu3090 }
  for (const name of probeNames) {
    const argv = probes?.[name]?.exec?.command
    if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg.length)) {
      throw Error('approved exec probes required')
    }
    approved[name] = probes[name]
  }
  return approved
}

async function manageGroup({ action, group, probes, reader, ...connection }) {
  if (!['create', 'read'].includes(action)) throw Error('Salad action')
  const approved = approvedGroup(probes)
  const request = saladApi({ ...connection, group })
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
    await request('POST', null, 201, body)
  }
  const record = await request('GET', '', 200)
  // The group UUID is not secret; the watchdog needs it even if verification below fails.
  const id = typeof record?.id === 'string' && uuid.test(record.id) && record.name === group ? record.id : null
  const inventory = await request('GET', '/instances', 200)
  if (!exactGroup(record, group) || !matchesSaladGroup(record, approved) || !emptyStopped(record, inventory?.instances)) {
    throw Object.assign(Error('Salad group verification'), { groupId: id })
  }
  return id
}

// Decrypt the existing CurrentUser DPAPI reader record (UTF-16LE, no entropy) in a child PowerShell.
// The token returns over the child's stdout pipe only: never argv, environment, console or logs.
function readReaderDpapi(record) {
  return { username: 'fishsticksboi1', password: readDpapiSecret(record, 'ghcr-salad-pilot-reader.dpapi') }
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

async function runCli(args, { prompt = maskedPrompt, run = manageGroup, output = console.log, readReader = readReaderDpapi } = {}) {
  try {
    const [action, group, probeFile, flag, readerRecord] = args
    const dpapi = args.length === 5 && flag === '--reader-dpapi'
    if (!(args.length === 3 || dpapi) || !['create', 'read'].includes(action) || !groupName.test(group)) throw Error('usage')
    const probes = JSON.parse(await readFile(probeFile, 'utf8'))
    approvedGroup(probes)
    const key = await prompt('Salad management key: ')
    const reader = action !== 'create' ? undefined : dpapi ? readReader(readerRecord) : {
      username: await prompt('GHCR reader username: '), password: await prompt('GHCR read-only token: '),
    }
    const id = await run({ action, group, probes, key, reader })
    if (typeof id === 'string' && uuid.test(id)) output('GROUP_ID ' + id)
  } catch (error) {
    if (typeof error?.groupId === 'string' && uuid.test(error.groupId)) output('GROUP_ID ' + error.groupId)
    output('FAIL SALAD_PILOT_GROUP')
    return 1
  }
  output('PASS SALAD_PILOT_GROUP')
  return 0
}

if (require.main === module) runCli(process.argv.slice(2)).then(code => { process.exitCode = code })

module.exports = { manageGroup, runCli, maskedPrompt, saladApi, exactGroup, image, readDpapiSecret }
