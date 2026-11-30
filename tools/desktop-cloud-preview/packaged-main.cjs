'use strict'

// Bundled only by packaged-smoke.cjs. Its synthetic session cannot reach hosted services.
const assert = require('node:assert/strict')
const { mkdirSync, readFileSync } = require('node:fs')
const { join, basename } = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, ipcMain } = require('electron')
const { registerCloudAiIpc } = require('../../electron/cloudAiIpc.ts')

const { createStep6Client } = require('./step6-client.cjs')
const { fixture: step6Fixture } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')
const { inspectStep6Preview } = require('./step6-preview-check.cjs')

const [profile, mode, sessionPath, caPath, action] = process.argv.slice(2)
assert(profile)
assert(mode === 'step6' && sessionPath && caPath &&
  [undefined, 'queue', 'resume', 'retry', 'cancel', 'failure'].includes(action))
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
if (!app.requestSingleInstanceLock()) process.exit(1)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('no-proxy-server')
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')

function step6Client(reference) {
  const { token, subject, expiresAt, origin } = JSON.parse(readFileSync(sessionPath, 'utf8'))
  assert(typeof origin === 'string' && /^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin), 'Expected loopback HTTPS origin')
  assert(Number(origin.split(':').at(-1)) <= 65535, 'Invalid loopback port')
  assert.equal(subject, step6Fixture.owner)
  assert(Number.isSafeInteger(expiresAt) && expiresAt > Date.now())
  const ca = readFileSync(caPath, 'utf8')
  assert(ca.includes('-----BEGIN CERTIFICATE-----'), 'Expected pinned CA')
  return { ipcClient: createStep6Client({ token, origin, ca, profile, reference }), expiresAt }
}

async function rehearse() {
  assert.equal(basename(app.getAppPath()), 'app.asar')
  const fixturePath = join(__dirname, 'fixture.wav')
  const sample = readFileSync(fixturePath)
  let window
  try {
    const fixture = step6Client(sample)
    const document = join(__dirname, 'step6.html')
    window = new BrowserWindow({ show: false, webPreferences: {
      preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, devTools: false,
    } })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    registerCloudAiIpc(ipcMain.handle.bind(ipcMain), { enabled: true,
      expectedDocument: pathToFileURL(document).href, getSender: () => window.webContents, client: fixture.ipcClient })
    window.webContents.session.setPermissionCheckHandler(() => false)
    window.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      callback({ cancel: url.protocol !== 'blob:' && (url.protocol !== 'file:' || !!url.hostname) })
    })
    await window.loadFile(document, { hash: String(fixture.expiresAt) })
    const execute = script => window.webContents.executeJavaScript(script, true)
    assert(await execute("typeof require === 'undefined' && typeof process === 'undefined'"))
    if (action) await inspectStep6Preview(execute, action)
    else {
      window.show()
      await new Promise(resolve => window.once('closed', resolve))
    }
  } finally {
    window?.destroy()
  }
}

app.whenReady().then(rehearse).then(() => app.exit(0), error => {
  console.error('FAIL isolated Electron rehearsal:', !action ? 'Could not open Step 6 preview' : error?.stack)
  app.exit(1)
})
