'use strict'

const { build } = require('esbuild')
const { createPackage } = require('@electron/asar')
const { execFileSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')

async function main() {
  const repo = resolve(__dirname, '../..')
  const parent = realpathSync(tmpdir())
  const scratch = realpathSync(mkdtempSync(join(parent, 'slipup-cloud-packaged-smoke-')))
  if (dirname(scratch) !== parent || !basename(scratch).startsWith('slipup-cloud-packaged-smoke-')) {
    throw Error('Unexpected rehearsal path')
  }
  const app = join(scratch, 'app')
  const profile = join(scratch, 'profile')
  const archive = join(scratch, 'app.asar')
  try {
    mkdirSync(app)
    mkdirSync(profile)
    const options = { absWorkingDir: repo, platform: 'node', bundle: true, target: 'node22', external: ['electron'] }
    await Promise.all([
      build({ ...options, entryPoints: ['tools/desktop-cloud-preview/packaged-main.cjs'], outfile: join(app, 'main.cjs') }),
      build({ ...options, stdin: { resolveDir: repo, contents:
        "const { contextBridge, ipcRenderer } = require('electron');" +
        "const { cloudAiBridge } = require('./electron/cloudAiBridge.ts');" +
        "contextBridge.exposeInMainWorld('cloudAi', cloudAiBridge(ipcRenderer.invoke.bind(ipcRenderer)));",
      }, outfile: join(app, 'preload.cjs') }),
    ])
    copyFileSync(join(repo, 'tools/gpu-smoke/reference.espeak-ng.wav'), join(app, 'fixture.wav'))
    for (const name of ['localhost-cert.pem', 'localhost-key.pem']) {
      copyFileSync(join(repo, 'tests/cloud-ai/tls-fixtures', name), join(app, name))
    }
    writeFileSync(join(app, 'package.json'), '{"name":"slipup-cloud-ai-offline-rehearsal","version":"0.0.0","main":"main.cjs"}')
    writeFileSync(join(app, 'index.html'), '<!doctype html><meta charset="utf-8">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; media-src blob:">' +
      '<title>SlipUpClipz Cloud AI offline rehearsal</title><p>Synthetic Cloud AI rehearsal</p>')
    await createPackage(app, archive)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    delete env.NODE_EXTRA_CA_CERTS
    delete env.NODE_TLS_REJECT_UNAUTHORIZED
    execFileSync(require('electron'), [archive, profile], { env, stdio: 'inherit', timeout: 35000 })
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(() => {
  console.error('FAIL isolated Electron package rehearsal')
  process.exitCode = 1
})
