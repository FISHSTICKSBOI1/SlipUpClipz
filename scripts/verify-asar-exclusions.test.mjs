import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateAsarEntries } from './verify-asar-exclusions.mjs'

const config = 'build/cloud-ai/production.json'

test('accepts the embedded config and unrelated packages', () => {
  assert.deepEqual(validateAsarEntries([
    '\\build\\cloud-ai\\production.json',
    '/node_modules/pgtools/index.js',
    '/node_modules/xtend-extra/index.js',
    '/node_modules/postgres/index.js',
  ]), [])
})

test('rejects each excluded package, including nested packages and directory entries', () => {
  const entries = [
    '/node_modules/pg',
    '\\node_modules\\pg-protocol\\index.js',
    '/node_modules/pgpass/index.js',
    '/node_modules/dependency/node_modules/postgres-array/index.js',
    'node_modules/split2/',
    'node_modules/xtend/index.js',
  ]
  const errors = validateAsarEntries([config, ...entries])
  assert.equal(errors.length, entries.length)
  for (const error of errors) assert.match(error, /^Excluded entry present:/)
})

test('requires the exact embedded config path', () => {
  assert.deepEqual(validateAsarEntries(['/build/cloud-ai/production.json.example']), [`Missing ${config}`])
})
