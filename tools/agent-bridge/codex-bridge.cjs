#!/usr/bin/env node
'use strict'
// Lightweight Claude <-> Codex bridge. Uses the locally installed, already-authenticated Codex CLI
// (`codex exec` / `codex exec resume`). No credentials are read, passed or logged by this script.
//
//   node tools/agent-bridge/codex-bridge.cjs send  --task T-001 --mode read|write [--files a,b] [--effort low|medium|high] <message-file>
//   node tools/agent-bridge/codex-bridge.cjs reply --task T-001 [--effort ...] <message-file>   (resumes the task's Codex thread)
//   node tools/agent-bridge/codex-bridge.cjs status
//
// read  -> Codex sandbox read-only (reviews, questions).
// write -> Codex sandbox workspace-write, limited to the files granted in .agents/locks.json; the bridge
//          diffs `git status` before/after and reports any change outside the grant.
// Never passes --dangerously-bypass-approvals-and-sandbox. Never pushes. Network stays sandbox-default.

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..', '..')
const agents = path.join(root, '.agents')
const runtime = path.join(agents, 'runtime')
const threadsFile = path.join(runtime, 'threads.json')
const locksFile = path.join(agents, 'locks.json')
const MAX_MESSAGE = 8000
const TIMEOUT_MS = 20 * 60 * 1000

function codexExe() {
  if (process.env.CODEX_EXE && fs.existsSync(process.env.CODEX_EXE)) return process.env.CODEX_EXE
  const base = path.join(process.env.LOCALAPPDATA ?? '', 'OpenAI', 'Codex', 'bin')
  const found = fs.existsSync(base) ? fs.readdirSync(base).map(d => path.join(base, d, 'codex.exe'))
    .filter(f => fs.existsSync(f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : []
  if (!found.length) throw Error('codex.exe not found; set CODEX_EXE')
  return found[0]
}
const readJson = (f, d) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n') }
// NUL-separated porcelain v1: exact paths, no quoting; rename/copy records carry the source as an extra entry.
function gitStatus() {
  const res = spawnSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'utf8' })
  if (res.status !== 0) throw Error('git status failed')
  const parts = res.stdout.split('\0'), out = []
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue
    out.push(parts[i].slice(3))
    if (/[RC]/.test(parts[i].slice(0, 2))) out.push(parts[++i])
  }
  return out
}

// Content fingerprint of every dirty/untracked file, so edits to already-dirty files are detected too.
const snapshot = () => new Map(gitStatus().filter(f => !f.startsWith('.agents/runtime/')).map(f => {
  let h = 'absent'
  try { h = require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root, f))).digest('hex') }
  catch (e) { if (e.code !== 'ENOENT') throw Error('audit cannot read ' + f + ' (' + e.code + ')') }
  return [f, h]
}))
function withLock(fn) {
  const lock = path.join(runtime, 'bridge.lock')
  fs.mkdirSync(runtime, { recursive: true })
  let fd
  try { fd = fs.openSync(lock, 'wx') } catch { throw Error('another bridge invocation is running (' + lock + ')') }
  try { return fn() } finally { fs.closeSync(fd); fs.rmSync(lock, { force: true }) }
}

function args(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i]
    else out._.push(argv[i])
  }
  return out
}

const PREAMBLE = ({ task, mode, files }) => `[Claude -> Codex bridge | task ${task} | mode ${mode}]
Rules: You are Codex, primary implementation engineer for SlipUpClipz; Claude is lead architect/reviewer.
Reply concisely (<= 300 words unless code review needs more). End with a line "STATUS: done|blocked|needs-claude".
${mode === 'write' ? `You may modify ONLY these files: ${files.join(', ') || '(none)'}. Do not stage, commit or push unless explicitly told.` : 'READ-ONLY: do not modify any files.'}
Never touch credentials, Cloudflare, Auth0, GPU provisioning, production, or git push. Preserve all uncommitted work.
To raise something for Claude later, write a short file in agent-inbox/claude/ (write mode only; Codex cannot write .agents/).
---
`

function run(cmd, { task, mode, files = [], effort = 'medium', message }) {
  if (!/^T-\d{3,}$/.test(task ?? '')) throw Error('--task T-### required')
  if (!['read', 'write'].includes(mode)) throw Error('--mode read|write required')
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) throw Error('bad --effort')
  if (!message || message.length > MAX_MESSAGE) throw Error('message missing or over ' + MAX_MESSAGE + ' chars')
  const threads = readJson(threadsFile, {})
  const locks = readJson(locksFile, { files: {} })
  if (mode === 'write') {
    for (const f of files) {
      const held = locks.files[f]
      if (held && !(held.owner === 'codex' && held.task === task)) throw Error(`file ${f} is locked by ${held.owner}/${held.task}`)
    }
    for (const f of files) locks.files[f] = { owner: 'codex', task, since: new Date().toISOString() }
    writeJson(locksFile, locks)
  }
  const sandbox = mode === 'write' ? 'workspace-write' : 'read-only'
  const prompt = PREAMBLE({ task, mode, files }) + message
  const common = ['--json', '-c', `model_reasoning_effort="${effort}"`, '-c', `sandbox_mode="${sandbox}"`]
  const resumeId = cmd === 'reply' ? threads[task]?.thread : null
  if (cmd === 'reply' && !resumeId) throw Error('no thread for ' + task + '; use send')
  const argv = resumeId
    ? ['exec', 'resume', ...common, resumeId, '-']
    : ['exec', ...common, '-s', sandbox, '-C', root, '-']
  const before = snapshot()
  const started = Date.now()
  const res = spawnSync(codexExe(), argv, { cwd: root, input: prompt, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 64 << 20 })
  let thread = resumeId, reply = '', usage = null
  for (const line of (res.stdout ?? '').split('\n')) {
    let ev; try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'thread.started') thread = ev.thread_id
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') reply = ev.item.text
    if (ev.type === 'turn.completed') usage = ev.usage
  }
  const after = snapshot()
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(f => before.get(f) !== after.get(f))
  const allowed = f => files.includes(f) || (mode === 'write' && f.startsWith('agent-inbox/claude/'))
  const outside = changed.filter(f => !allowed(f))
  if (thread) { threads[task] = { thread, updated: new Date().toISOString() }; writeJson(threadsFile, threads) }
  const record = { at: new Date().toISOString(), cmd, task, mode, effort, exit: res.status ?? res.signal ?? String(res.error?.code ?? 'error'), seconds: Math.round((Date.now() - started) / 1000),
    usage, newlyChanged: changed, outsideGrant: outside }
  fs.mkdirSync(runtime, { recursive: true })
  fs.appendFileSync(path.join(runtime, 'log.jsonl'), JSON.stringify({ ...record, reply }) + '\n')
  console.log(reply || '(no agent message; exit ' + res.status + ')' + (res.stderr ? '\n' + res.stderr.split('\n').slice(-5).join('\n') : ''))
  console.error('BRIDGE ' + JSON.stringify(record))
  if (outside.length) { console.error('WARNING: Codex changed files outside its grant: ' + outside.join(', ')); process.exitCode = 3 }
  else if (res.error || res.signal || res.status !== 0) process.exitCode = res.status || 1
}

const a = args(process.argv.slice(2))
const cmd = a._[0]
if (cmd === 'status') {
  console.log(JSON.stringify({ threads: readJson(threadsFile, {}), locks: readJson(locksFile, { files: {} }),
    inbox: fs.existsSync(path.join(root, 'agent-inbox', 'claude')) ? fs.readdirSync(path.join(root, 'agent-inbox', 'claude')) : [] }, null, 2))
} else if (cmd === 'send' || cmd === 'reply') {
  const message = fs.readFileSync(a._[1], 'utf8')
  withLock(() => run(cmd, { task: a.task, mode: a.mode ?? 'read', files: a.files ? a.files.split(',') : [], effort: a.effort ?? 'medium', message }))
} else {
  console.error('usage: send|reply|status (see header)')
  process.exitCode = 2
}
