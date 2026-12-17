'use strict'

const childProcess = require('node:child_process')

const probe = 'import sys; print(chr(46).join(map(str, sys.version_info[:3]))); print(sys.executable)'
const options = { encoding: 'utf8', timeout: 5000, windowsHide: true }

function requirePython() {
  const override = process.env.SLIPUP_TEST_PYTHON
  let result = childProcess.spawnSync(override || 'python', ['-I', '-c', probe], options)
  // Windows app execution aliases can resolve in PowerShell but fail in CreateProcess.
  if (!override && process.platform === 'win32' && result.error) {
    result = childProcess.spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', "python -I -c '" + probe + "'; exit $LASTEXITCODE",
    ], options)
  }
  const [version, executable] = (result.stdout ?? '').trim().split(/\r?\n/)
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (result.status === 0 && match && executable) {
    const [, major, minor] = match.map(Number)
    if (major > 3 || (major === 3 && minor >= 11)) return executable
  }
  throw new Error('Python >= 3.11 required (set SLIPUP_TEST_PYTHON)\nDetected version: ' +
    (match ? version : 'unavailable'))
}

if (require.main === module) {
  try {
    process.stdout.write(requirePython() + '\n')
  } catch (error) {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  }
}

module.exports = { requirePython }
