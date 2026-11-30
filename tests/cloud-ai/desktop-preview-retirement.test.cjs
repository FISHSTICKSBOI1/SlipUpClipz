'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { existsSync } = require('node:fs')
const { basename, resolve } = require('node:path')
const { test } = require('node:test')

const root = resolve(__dirname, '../..')

function assertNoReferences(pattern, excluded) {
  const result = spawnSync('git', ['grep', '--untracked', '-n', '-I', '-i', '-E', pattern,
    '--', '.', `:(exclude)${excluded}/**`], {
    cwd: root, encoding: 'utf8', windowsHide: true,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout || result.stderr)
}

test('the retired desktop pilot adapter and packaged Step 6 preview stay out of the executable tree', () => {
  assertNoReferences(['cloudAiPilot', 'pilot'].map(prefix => prefix + 'References').join('|'), 'electron')

  const tools = 'tools/desktop-cloud-preview/'
  const retiredFiles = [
    ...['main', 'smoke'].map(name => tools + 'packaged-' + name + '.cjs'),
    ...['client', 'preview-check', 'rehearsal'].map(name => tools + 'step6-' + name + '.cjs'),
    tools + 'step6-' + 'renderer.tsx',
    tools + 'step6' + '.html',
    'tests/cloud-ai/step6-' + 'rehearsal.test.cjs',
  ]
  for (const file of retiredFiles) assert.equal(existsSync(resolve(root, file)), false, file)
  const names = retiredFiles.map(file => basename(file).replace(/\.(?:cjs|tsx)$/, ''))
  // Historical handoffs can still name the old tools. Cover source and package scripts.
  assertNoReferences(names.map(name => name.replaceAll('.', '[.]')).join('|'), 'docs')
})
