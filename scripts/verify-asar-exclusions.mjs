import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const productionConfig = 'build/cloud-ai/production.json'
const excludedPackage = /(?:^|\/)node_modules\/(?:pg(?:-[^/]*)?|pgpass|postgres-[^/]*|split2|xtend)(?:\/|$)/i

export function validateAsarEntries(entries) {
  const paths = entries.map((entry) => entry.replace(/\\/g, '/').replace(/^\/+/, ''))
  const errors = paths.filter((entry) => excludedPackage.test(entry))
    .map((entry) => `Excluded entry present: ${entry}`)
  if (!paths.includes(productionConfig)) errors.push(`Missing ${productionConfig}`)
  return errors
}

export function loadAsar() {
  let asarModule
  try {
    asarModule = require.resolve('@electron/asar')
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    const builderRequire = createRequire(require.resolve('app-builder-lib'))
    asarModule = builderRequire.resolve('@electron/asar')
  }
  return require(asarModule)
}

export function verifyAsarExclusions(asarPath) {
  const errors = validateAsarEntries(loadAsar().listPackage(asarPath))
  if (errors.length) throw new Error(errors.join('\n'))
  console.log(`[verify-asar-exclusions] OK: ${asarPath}`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-asar-exclusions.mjs <app.asar>')
    verifyAsarExclusions(process.argv[2])
  } catch (error) {
    console.error(`[verify-asar-exclusions] ${error.message}`)
    process.exitCode = 1
  }
}
