'use strict'

const assert = require('node:assert/strict')
const { existsSync, readFileSync, statSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

const publicDir = path.resolve(__dirname, '../../website/public')
const rules = readFileSync(path.join(publicDir, '_redirects'), 'utf8').split(/\r?\n/)
  .map(line => line.trim())
  .filter(line => line && !line.startsWith('#'))
  .map(line => line.split(/\s+/))

test('Cloud AI rewrite follows the download rule, precedes the 404 and targets the public function', () => {
  const filename = require.resolve('../../netlify/functions/cloud-ai.cjs')
  const target = `/.netlify/functions/${path.basename(filename, '.cjs')}`
  const index = rules.findIndex(([from]) => from === '/cloud-ai/*')
  const downloadIndex = rules.findIndex(([from]) => from === '/download/latest')
  const fallbackIndex = rules.findIndex(([from]) => from === '/*')
  assert.ok(downloadIndex >= 0 && downloadIndex < index && index < fallbackIndex)
  assert.deepEqual(rules[index], ['/cloud-ai/*', target, '200'])
  assert.deepEqual(rules[fallbackIndex], ['/*', '/404.html', '404'])
  assert.ok(rules.every(([, to]) => !to.includes('cloud-ai-maintenance')))
})

// Models the exact paths, trailing wildcards and static-file shadowing in this file.
function route(requestPath) {
  const asset = path.join(publicDir, requestPath)
  const isStatic = existsSync(asset) && statSync(asset).isFile()
  for (const [from, to, status] of rules) {
    const matches = from.endsWith('*') ? requestPath.startsWith(from.slice(0, -1)) : requestPath === from
    if (matches && (!isStatic || status.endsWith('!'))) return [to, Number.parseInt(status, 10)]
  }
  if (isStatic) return [requestPath, 200]
}

test('offline routing rewrites balance, serves ads.txt directly and applies the 404 fallback', () => {
  assert.deepEqual(route('/cloud-ai/balance'), ['/.netlify/functions/cloud-ai', 200])
  assert.deepEqual(route('/ads.txt'), ['/ads.txt', 200])
  assert.deepEqual(route('/missing-offline-route'), ['/404.html', 404])
})
