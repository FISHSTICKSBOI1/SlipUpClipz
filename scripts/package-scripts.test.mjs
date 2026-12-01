import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { buildConfigArgs } from './package-msix.mjs'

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

const msixOptions = {
  builderVersion: '1.0.7',
  publicVersion: '0.1.6',
  outputDir: 'release-msix',
  identity: {},
}

test('Store packaging embeds both versions in their own metadata fields', () => {
  const args = buildConfigArgs(msixOptions)
  const storeVersionArg = args.indexOf('--config.extraMetadata.version=1.0.7')
  assert.notEqual(storeVersionArg, -1)
  assert.equal(args[storeVersionArg + 1], '--config.extraMetadata.slipUpClipzPublicVersion=0.1.6')
  assert.ok(!args.includes('--config.extraMetadata.slipUpClipzPublicVersion=1.0.7'))
})

test('Store packaging rejects public versions outside plain semver', () => {
  for (const publicVersion of [undefined, 123, 'v0.1.6', '0.1', '0.1.6.0', '00.1.6', '0.1.6-beta', '0.1.6+build', '0.1.6\n']) {
    assert.throws(() => buildConfigArgs({ ...msixOptions, publicVersion }), /plain Major\.Minor\.Patch/)
  }
})
