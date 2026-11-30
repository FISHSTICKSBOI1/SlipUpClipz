'use strict'

const { build } = require('esbuild')
const { createPackage } = require('@electron/asar')
const { spawn } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

async function withPackagedPreview(run) {
  const repo = resolve(__dirname, '../..')
  const parent = realpathSync(tmpdir())
  const scratch = realpathSync(mkdtempSync(join(parent, 'slipup-cloud-packaged-smoke-')))
  if (dirname(scratch) !== parent || !basename(scratch).startsWith('slipup-cloud-packaged-smoke-')) {
    throw Error('Unexpected rehearsal path')
  }
  const app = join(scratch, 'app')
  const archive = join(scratch, 'app.asar')
  try {
    mkdirSync(app)
    const options = { absWorkingDir: repo, platform: 'node', bundle: true, target: 'node22', external: ['electron'] }
    await Promise.all([
      build({ ...options, entryPoints: ['tools/desktop-cloud-preview/packaged-main.cjs'], outfile: join(app, 'main.cjs') }),
      build({ ...options, stdin: { resolveDir: repo, contents:
        "const { contextBridge, ipcRenderer } = require('electron');" +
        "const { cloudAiBridge } = require('./electron/cloudAiBridge.ts');" +
        "contextBridge.exposeInMainWorld('cloudAi', cloudAiBridge(ipcRenderer.invoke.bind(ipcRenderer)));",
      }, outfile: join(app, 'preload.cjs') }),
      build({ absWorkingDir: repo, platform: 'browser', bundle: true, jsx: 'automatic',
        entryPoints: ['tools/desktop-cloud-preview/step6-renderer.tsx'], outfile: join(app, 'step6.js'),
        define: { 'process.env.NODE_ENV': '"production"', STEP6_REFERENCE: JSON.stringify(
          readFileSync(join(repo, 'tools/gpu-smoke/reference.espeak-ng.wav')).toString('base64')) },
      }),
    ])
    copyFileSync(join(repo, 'tools/gpu-smoke/reference.espeak-ng.wav'), join(app, 'fixture.wav'))
    for (const name of ['localhost-cert.pem', 'localhost-key.pem']) {
      copyFileSync(join(repo, 'tests/cloud-ai/tls-fixtures', name), join(app, name))
    }
    writeFileSync(join(app, 'package.json'), '{"name":"slipup-cloud-ai-offline-rehearsal","version":"0.0.0","main":"main.cjs"}')
    writeFileSync(join(app, 'index.html'), '<!doctype html><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src blob:">' +
      '<title>SlipUpClipz Cloud AI offline rehearsal</title><p>Synthetic Cloud AI rehearsal</p>')
    writeFileSync(join(app, 'step6.html'), '<!doctype html><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; media-src blob:; connect-src blob:">' +
      '<title>SlipUpClipz Step 6 preview</title><div id="root"></div><script defer src="./step6.js"></script>')
    await createPackage(app, archive)
    return await run(archive, scratch)
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function launchPreview(archive, args, { inherit = false, signal, onOutput, windowsHide = true } = {}) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  delete env.NODE_EXTRA_CA_CERTS
  delete env.NODE_TLS_REJECT_UNAUTHORIZED
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY', 'ELECTRON_NO_SANDBOX']) delete env[name]
  const child = spawn(require('electron'), [archive, ...args], {
    env, stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], signal, windowsHide,
  })
  let stdout = '', stderr = ''
  child.stdout?.on('data', chunk => { stdout += chunk; onOutput?.(chunk.toString()) })
  child.stderr?.on('data', chunk => { stderr += chunk })
  return new Promise((resolve, reject) => {
    let spawnError
    child.once('error', error => { spawnError = error })
    child.once('close', code => {
      if (spawnError) reject(spawnError)
      else if (code === 0) resolve(stdout)
      else reject(Error('Electron preview exited ' + code + ': ' + stderr))
    })
  })
}

if (require.main === module) {
  const args = process.argv.slice(2)
  withPackagedPreview((archive, scratch) => {
    if (args.length === 3 && args[0] === 'step6') {
      const [mode, session, ca] = args
      return launchPreview(archive, [join(dirname(resolve(session)), 'desktop-profile'), mode, resolve(session), resolve(ca)],
        { inherit: true, windowsHide: false })
    }
    if (args.length) throw Error('Usage: packaged-smoke.cjs [step6 SESSION_FILE CA_FILE]')
    return launchPreview(archive, [join(scratch, 'profile')], { inherit: true, signal: AbortSignal.timeout(35_000) })
  }).catch(error => {
    console.error('FAIL isolated Electron package rehearsal:', error.message)
    process.exitCode = 1
  })
}

module.exports = { withPackagedPreview, launchPreview }
