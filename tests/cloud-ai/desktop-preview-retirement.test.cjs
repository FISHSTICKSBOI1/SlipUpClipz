'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { resolve } = require('node:path')
const { test } = require('node:test')

test('the repository outside electron has no references to the retired desktop pilot adapter or option', () => {
  const option = 'pilot' + 'References'
  const adapter = 'cloudAiPilot' + 'References'
  const result = spawnSync('git', ['grep', '--untracked', '-n', '-I', '-i', '-E', `${adapter}|${option}`,
    '--', '.', ':(exclude)electron/**'], {
    cwd: resolve(__dirname, '../..'), encoding: 'utf8', windowsHide: true,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout || result.stderr)
})
