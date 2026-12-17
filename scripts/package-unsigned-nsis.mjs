import { execFileSync, execSync } from 'node:child_process'
import { mkdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkCloudAiConfig } from './check-cloud-ai-config.mjs'
import { verifyAsarExclusions } from './verify-asar-exclusions.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const signingVars = new Set(['CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD'])
const usage = 'Usage: node scripts/package-unsigned-nsis.mjs [--skip-app-build] [new-output-directory]'

export function assertNoSigningCredentials(env) {
  const configured = Object.keys(env).find((name) => signingVars.has(name.toUpperCase()))
  if (configured) throw new Error(`Clear ${configured} before packaging an unsigned test installer.`)
}

export function parseOutputDir(args, { projectDir = root, tempDir = tmpdir(), timestamp = Date.now() } = {}) {
  if (args.length > 1 || (args.length === 1 && (!args[0].trim() || args[0].startsWith('-')))) {
    throw new Error(usage)
  }
  const outputDir = path.resolve(args[0] ?? path.join(tempDir, `slipupclipz-unsigned-${timestamp}`))
  // Resolve the existing parent to detect junctions or symlinks into the worktree.
  const canonical = path.join(realpathSync(path.dirname(outputDir)), path.basename(outputDir))
  const relative = path.relative(realpathSync(projectDir), canonical)
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')) {
    throw new Error('The output directory must be outside the repository.')
  }
  return canonical
}

export function parseArgs(args, options) {
  const outputArgs = args.filter((arg) => arg !== '--skip-app-build')
  const skipFlags = args.length - outputArgs.length
  if (skipFlags > 1) throw new Error(usage)
  return { output: parseOutputDir(outputArgs, options), skipAppBuild: skipFlags === 1 }
}

function assertNotSigned(file) {
  const status = execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; (Get-AuthenticodeSignature -LiteralPath $env:SLIPUPCLIPZ_TEST_SIGNATURE_PATH).Status.ToString()',
  ], {
    encoding: 'utf8',
    env: { ...process.env, SLIPUPCLIPZ_TEST_SIGNATURE_PATH: file },
  }).trim()
  if (status !== 'NotSigned') throw new Error(`Expected NotSigned for ${file}, got ${status || 'no status'}.`)
}

async function main() {
  assertNoSigningCredentials(process.env)
  const { output, skipAppBuild } = parseArgs(process.argv.slice(2))
  if (process.platform !== 'win32') throw new Error('Unsigned NSIS packaging requires Windows.')
  checkCloudAiConfig()

  const require = createRequire(import.meta.url)
  const { build, Platform, Arch } = require('electron-builder')
  const artifactName = '${productName}-${version}-UNSIGNED-TEST.${ext}'
  const { version } = require('../package.json')
  mkdirSync(output)
  if (!skipAppBuild) {
    execSync('npm run build', { cwd: root, env: process.env, stdio: 'inherit' })
  }
  await build({
    projectDir: root,
    targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
    publish: 'never',
    config: { directories: { output }, win: { signExecutable: false }, nsis: { artifactName } },
  })
  const unpacked = path.join(output, 'win-unpacked')
  assertNotSigned(path.join(output, `SlipUpClipz-${version}-UNSIGNED-TEST.exe`))
  assertNotSigned(path.join(unpacked, 'SlipUpClipz.exe'))
  verifyAsarExclusions(path.join(unpacked, 'resources', 'app.asar'))
  console.log(`[package-unsigned-nsis] Verified unsigned installer and application in ${output}`)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main()
  } catch (error) {
    console.error(`[package-unsigned-nsis] ${error.message}`)
    process.exitCode = 1
  }
}
