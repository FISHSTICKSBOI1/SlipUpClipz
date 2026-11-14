'use strict'

const { spawnSync } = require('node:child_process')
const { randomBytes, randomUUID } = require('node:crypto')

const probe = process.platform === 'win32' && spawnSync('python', ['-I', '-c', 'import sys; print(sys.executable)'],
  { encoding: 'utf8', windowsHide: true, timeout: 5000 })
const python = probe?.status === 0 ? probe.stdout.trim() : null
const launcherCredentials = () => ({python, launcherId: randomUUID(), evidenceKey: randomBytes(32)})

module.exports = { python, launcherCredentials }
