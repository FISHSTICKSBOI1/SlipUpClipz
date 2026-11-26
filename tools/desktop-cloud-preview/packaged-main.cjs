'use strict'

// Bundled only by packaged-smoke.cjs. Its synthetic session cannot reach hosted services.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join, basename } = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, ipcMain } = require('electron')
const { createDesktopPreview } = require('../../tests/cloud-ai/desktop-preview.cjs')
const { registerCloudAiIpc } = require('../../electron/cloudAiIpc.ts')
const { createCloudAiHttps } = require('../../electron/cloudAiHttps.ts')
const { listenPilotDesktop } = require('../../netlify/lib/cloud-ai/pilot-loopback.cjs')

app.setPath('userData', process.argv.at(-1))

async function rehearse() {
  assert.equal(basename(app.getAppPath()), 'app.asar')
  const fixturePath = join(__dirname, 'fixture.wav')
  const sample = readFileSync(fixturePath)
  const cert = readFileSync(join(__dirname, 'localhost-cert.pem'))
  const key = readFileSync(join(__dirname, 'localhost-key.pem'))
  let server, window
  let now = Date.now()
  try {
    const fixture = await createDesktopPreview(sample, undefined, true, () => now, async handle => {
      server = await listenPilotDesktop({ tls:{cert,key}, handle, port:0 })
      return createCloudAiHttps('https://127.0.0.1:' + server.address().port, cert.toString('utf8'), { pilotReferences: true })
    })

    const document = join(__dirname, 'index.html')
    window = new BrowserWindow({ show: false, webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, devTools: false,
    } })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    registerCloudAiIpc(ipcMain.handle.bind(ipcMain), { enabled: true,
      expectedDocument: pathToFileURL(document).href, getSender: () => window.webContents, client: fixture.ipcClient })
    await window.loadFile(document)
    const execute = script => window.webContents.executeJavaScript(script, true)
    assert(await execute("typeof require === 'undefined' && typeof process === 'undefined'"))
    const call = async expression => {
      const result = await execute(expression)
      assert.equal(result?.ok, true, 'expected authenticated IPC operation')
      return result.value
    }
    const balanceBefore = await call('window.cloudAi.balance()')
    assert.equal((await call('window.cloudAi.requestCapacity()')).phase, 'starting')
    assert.deepEqual(await call('window.cloudAi.balance()'), balanceBefore)
    now += 1000
    await fixture.reconcile()
    assert.equal((await call('window.cloudAi.capacityStatus()')).phase, 'downloading')
    now += 3300
    await fixture.reconcile()
    assert.equal((await call('window.cloudAi.capacityStatus()')).phase, 'ready')
    assert.equal((await execute(`window.cloudAi.submit({ consent: true,
      audioWav: new Uint8Array(Array.from(atob(${JSON.stringify(sample.toString('base64'))}), x => x.charCodeAt(0))),
      text: 'An unapproved sentence.', refText: 'The little paper boat sailed across the quiet pond.' })`)).ok, false)
    const job = await call(`window.cloudAi.submit({ consent: true,
      audioWav: new Uint8Array(Array.from(atob(${JSON.stringify(sample.toString('base64'))}), x => x.charCodeAt(0))),
      text: 'Hello there.', refText: 'The little paper boat sailed across the quiet pond.' })`)
    const id = JSON.stringify(job.id)
    const success = await call(`window.cloudAi.status(${id})`)
    assert.equal(success.status, 'succeeded')
    assert.equal(success.chargedCredits, 1)
    const playback = await execute(`(async () => {
      const reply = await window.cloudAi.audio(${id});
      if (!reply.ok) return null;
      const audio = new Audio();
      const url = URL.createObjectURL(new Blob([reply.value], { type: 'audio/wav' }));
      try {
        audio.src = url;
        await audio.play();
        return audio.duration;
      } finally { audio.pause(); URL.revokeObjectURL(url); }
    })()`)
    assert(playback > 0)
    const balanceAfter = await call('window.cloudAi.balance()')
    assert.equal(balanceAfter.available, balanceBefore.available - 1)
    assert.equal(balanceAfter.reserved, 0)
    await fixture.reconcile()
    now += 20 * 60_000
    await fixture.reconcile()
    await fixture.reconcile()
    assert.equal((await call('window.cloudAi.capacityStatus()')).phase, 'stopped')
    console.log('PASS offline app.asar: trusted preload, HTTPS, startup, WAV playback, one credit, idle shutdown')
  } finally {
    window?.destroy()
    server?.closeAllConnections()
    server?.close()
  }
}

app.whenReady().then(rehearse).then(() => app.exit(0), error => {
  console.error('FAIL isolated Electron rehearsal:', error instanceof assert.AssertionError ? error.stack : error?.message)
  app.exit(1)
})
