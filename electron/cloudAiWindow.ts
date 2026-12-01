/// <reference types="vite/client" />
import { app, BrowserWindow, dialog, ipcMain, Menu, MenuItem, protocol, safeStorage, session, shell } from 'electron'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { MAX_WAV_BYTES } from '../shared/aiReference.ts'
import html from '../src/components/cloud/window.html?raw'
import style from '../src/components/cloud/window.css?raw'
import script from '../src/components/cloud/window.js?raw'
import type { loadCloudAiDevSession } from './cloudAiDevSession.ts'
import { createCloudAiAuth } from './cloudAiAuth.ts'
import { CLOUD_AI_DOCUMENT, CLOUD_AI_WINDOW_FLAG } from './cloudAiBridge.ts'
import { CloudDesktopError, createCloudAiClient } from './cloudAiClient.ts'
import { loadDesktopCloudConfig } from './cloudAiConfig.ts'
import { createCloudAiHttps } from './cloudAiHttps.ts'
import { registerProductionCloudAiIpc } from './cloudAiIpc.ts'
import { createCloudRecovery } from './cloudAiRecovery.ts'
import { cloudEncryption, createCloudRefreshStore } from './cloudAiStorage.ts'

const scheme = 'slipup-cloud'
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

async function pickReference(window: BrowserWindow) {
  const selected = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    filters: [{ name: 'WAV audio', extensions: ['wav'] }],
  })
  if (selected.canceled || !selected.filePaths[0]) return null
  const path = selected.filePaths[0]
  try {
    const file = await open(path, 'r')
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new CloudDesktopError('invalid_audio')
      if (stat.size > MAX_WAV_BYTES) throw new CloudDesktopError('body_too_large')
      const bytes = Buffer.alloc(MAX_WAV_BYTES + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length > MAX_WAV_BYTES) throw new CloudDesktopError('body_too_large')
      return { name: basename(path), bytes: bytes.subarray(0, length) }
    } finally {
      await file.close()
    }
  } catch (error) {
    if (error instanceof CloudDesktopError) throw error
    throw new CloudDesktopError('reference_unreadable')
  }
}

export function prepareCloudAiWindow(getMainWindow: () => BrowserWindow | null, preload: string,
  devSession?: ReturnType<typeof loadCloudAiDevSession>) {
  const dev = app.isPackaged === false ? devSession : null
  const { config, reason } = dev ? { config: dev.config, reason: null } : loadDesktopCloudConfig({ isPackaged: app.isPackaged, appRoot: app.getAppPath(), env: process.env })
  if (reason) console.warn(reason)
  if (!config) return null
  protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, stream: true } }])

  return function installCloudAiWindow() {
    const partition = 'slipup-cloud-ai'
    const cloudSession = session.fromPartition(partition)
    cloudSession.setPermissionCheckHandler(() => false)
    cloudSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    const assets = new Map([
      [CLOUD_AI_DOCUMENT, ['text/html; charset=utf-8', html]],
      [CLOUD_AI_DOCUMENT + 'window.css', ['text/css; charset=utf-8', style]],
      [CLOUD_AI_DOCUMENT + 'window.js', ['application/javascript; charset=utf-8', script]],
    ])
    cloudSession.protocol.handle(scheme, request => {
      const asset = request.method === 'GET' && assets.get(request.url)
      return asset ? new Response(asset[1], { headers: {
        'Content-Type': asset[0], 'Content-Security-Policy': csp,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      } }) : new Response(null, { status: 404 })
    })

    let cloudWindow: BrowserWindow | null = null
    let windowLifetime: AbortController | undefined
    const tenant = createHash('sha256').update(JSON.stringify([config.issuer, config.clientId, config.audience])).digest('hex')
    const directory = join(app.getPath('userData'), 'cloud-ai-v1', tenant)
    const auth = dev?.createAuth(() => clearReference()) ?? createCloudAiAuth({
      issuer: config.issuer, clientId: config.clientId, audience: config.audience,
      openBrowser: url => shell.openExternal(url),
      store: createCloudRefreshStore(directory, safeStorage),
      onAccountEnded: () => clearReference(),
    })
    const client = createCloudAiClient({
      contract: 'v1.5', enabled: true, consentVersion: config.consentVersion,
      session: auth.session, refresh: auth.refresh, invalidate: auth.invalidate,
      request: createCloudAiHttps(config.apiOrigin, dev?.ca),
      recovery: createCloudRecovery(join(directory, 'recovery'), cloudEncryption(safeStorage)),
    })
    const { clearReference } = registerProductionCloudAiIpc((channel, listener) => ipcMain.handle(channel, listener), {
      expectedDocument: CLOUD_AI_DOCUMENT,
      getSender: () => cloudWindow?.webContents ?? null,
      client, session: auth.session, signIn: () => {
        if (!windowLifetime) throw new CloudDesktopError('sign_in_cancelled')
        return auth.signIn(windowLifetime.signal)
      },
      cancelSignIn: auth.cancelSignIn, resetSavedSignIn: auth.resetSavedSignIn, signOut: auth.signOut,
      consentText: config.consentText, consentVersion: config.consentVersion,
      pickReference: () => cloudWindow ? pickReference(cloudWindow) : Promise.resolve(null),
    })

    function focusLocal() {
      cloudWindow?.close()
      const local = getMainWindow()
      if (local?.isMinimized()) local.restore()
      local?.show()
    }

    function openCloud() {
      if (cloudWindow) {
        if (cloudWindow.isMinimized()) cloudWindow.restore()
        cloudWindow.show()
        return
      }
      const parent = getMainWindow()
      if (!parent) return
      const window = new BrowserWindow({
        parent, width: 660, height: 800, minWidth: 360, minHeight: 420, show: false,
        title: 'SlipUpClipz Voice AI', backgroundColor: '#090b12', autoHideMenuBar: true,
        webPreferences: {
          preload, partition, additionalArguments: [CLOUD_AI_WINDOW_FLAG],
          contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false,
        },
      })
      const lifetime = new AbortController()
      cloudWindow = window
      windowLifetime = lifetime
      window.setMenu(null)
      const contents = window.webContents
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('will-frame-navigate', event => event.preventDefault())
      contents.on('will-redirect', event => event.preventDefault())
      contents.on('did-start-navigation', clearReference)
      window.once('ready-to-show', () => window.show())
      window.once('close', () => lifetime.abort())
      window.once('closed', () => {
        lifetime.abort()
        clearReference()
        cloudWindow = null
        windowLifetime = undefined
      })
      void window.loadURL(CLOUD_AI_DOCUMENT).catch(() => { if (!window.isDestroyed()) window.close() })
    }

    const menu = Menu.getApplicationMenu()
    menu?.append(new MenuItem({ label: 'Voice AI', submenu: [
      { label: 'Local', click: focusLocal },
      { label: 'Cloud', click: openCloud },
    ] }))
    if (menu) Menu.setApplicationMenu(menu)
    app.once('will-quit', auth.stop)
  }
}
