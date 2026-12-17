'use strict'

const assert = require('node:assert/strict')
const childProcess = require('node:child_process')
const { test } = require('node:test')
const { requirePython } = require('../../tools/python-preflight.cjs')

test('Python preflight reports the version from an older interpreter', t => {
  const previous = process.env.SLIPUP_TEST_PYTHON
  process.env.SLIPUP_TEST_PYTHON = 'old-python'
  t.after(() => {
    if (previous === undefined) delete process.env.SLIPUP_TEST_PYTHON
    else process.env.SLIPUP_TEST_PYTHON = previous
  })
  const launch = t.mock.method(childProcess, 'spawnSync', () => ({
    status: 0,
    stdout: '3.10.11\nold-python\n',
  }))

  assert.throws(requirePython, {
    message: 'Python >= 3.11 required (set SLIPUP_TEST_PYTHON)\nDetected version: 3.10.11',
  })
  assert.equal(launch.mock.callCount(), 1)
  const [executable, args] = launch.mock.calls[0].arguments
  assert.equal(executable, 'old-python')
  assert.deepEqual(args.slice(0, 2), ['-I', '-c'])
  assert.match(args[2], /sys\.version_info/)
})
