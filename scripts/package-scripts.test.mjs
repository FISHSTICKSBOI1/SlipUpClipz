import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('npm scripts route AppX and MSIX packaging through the wrapper', () => {
  for (const [name, script] of Object.entries(scripts)) {
    assert.doesNotMatch(
      script,
      /\belectron-builder\b[^&|;\r\n]*?[\s=,"'](?:appx|msix)(?=$|[\s,"'&|;])/i,
      `${name} must use scripts/package-msix.mjs for Store packaging`,
    )
  }
  assert.match(scripts['package:win-all'], /(?:npm run package:msix|node scripts\/package-msix\.mjs)(?=\s|$)/)
})

test('package:unsigned runs the unsigned NSIS wrapper', () => {
  assert.equal(scripts['package:unsigned'], 'node scripts/package-unsigned-nsis.mjs')
})

test('only release can publish', () => {
  assert.match(scripts.release, /\belectron-builder\b[^&|;\r\n]*\s--publish always(?:\s|$)/)
  for (const [name, script] of Object.entries(scripts)) {
    if (name === 'release') continue
    assert.doesNotMatch(
      script,
      /(?:^|\s)--publish(?=$|[\s=])(?!(?:\s+|=)["']?never["']?(?=$|[\s&|;]))/,
      `${name} must not publish`,
    )
  }
})
