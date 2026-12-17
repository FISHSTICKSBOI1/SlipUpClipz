import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { assertNoSigningCredentials, parseArgs, parseOutputDir } from './package-unsigned-nsis.mjs'

const projectDir = fileURLToPath(new URL('../', import.meta.url))
const tempDir = realpathSync(tmpdir())
const options = { projectDir, tempDir, timestamp: 123 }

test('resolves the default and an explicit output directory outside the repo', () => {
  assert.equal(parseOutputDir([], options), path.join(tempDir, 'slipupclipz-unsigned-123'))
  const custom = path.join(tempDir, 'custom unsigned output')
  assert.equal(parseOutputDir([custom], options), custom)
})

test('rejects the repo, its descendants, and malformed arguments', () => {
  for (const output of [path.resolve(projectDir), path.join(projectDir, 'build', 'unsigned')]) {
    assert.throws(() => parseOutputDir([output], options), /outside the repository/)
  }
  for (const args of [[''], ['--publish'], ['one', 'two']]) {
    assert.throws(() => parseOutputDir(args, options), /Usage:/)
  }
})

test('parses the optional app build skip flag with either output directory form', () => {
  const output = path.join(tempDir, 'custom unsigned output')
  assert.deepEqual(parseArgs([output], options), { output, skipAppBuild: false })
  assert.deepEqual(parseArgs(['--skip-app-build'], options), {
    output: path.join(tempDir, 'slipupclipz-unsigned-123'),
    skipAppBuild: true,
  })
  assert.deepEqual(parseArgs([output, '--skip-app-build'], options), { output, skipAppBuild: true })
  assert.deepEqual(parseArgs(['--skip-app-build', output], options), { output, skipAppBuild: true })
  assert.throws(() => parseArgs(['--skip-app-build', '--skip-app-build'], options), /Usage:/)
  assert.throws(() => parseArgs(['--skip-app-build', '--publish'], options), /Usage:/)
})

test('rejects signing variables by presence, including empty and lowercase Windows keys', () => {
  assert.doesNotThrow(() => assertNoSigningCredentials({ PATH: 'local-bin' }))
  for (const key of ['CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD', 'csc_link']) {
    assert.throws(() => assertNoSigningCredentials({ [key]: '' }), new RegExp(key))
  }
})
