import { app, dialog, ipcMain, type BrowserWindow } from 'electron'
import { rmSync } from 'node:fs'
import path from 'node:path'
import {
  bundledRuntimeDirectory,
  componentDirectory,
  componentFilesReady,
  customerInstallError,
  downloadUrlAllowed,
  inspectInstalledRuntime,
  localAppDataDirectory,
  pinIsPublishable,
  readAiComponentPin,
  voiceCloningStorageDecision,
  voiceEngineInstallPolicy,
  type AiComponentStatus,
  type RuntimeInstallState,
} from './aiComponent.js'
import { downloadArchive, partialArchiveBytes } from './aiComponentDownload.js'
import { replaceAiWorkerRuntime } from './aiWorker.js'
import { freeBytesAt, InstallFlight, installVerifiedArchive } from './aiComponentInstall.js'
import { PREPARING_DOWNLOAD_STAGE, voiceDownloadDecision } from '../shared/voiceInstallClick.js'
import { currentLicenseSnapshot, revalidateStoredLicenseBeforeDownload } from './license.js'
import { STORE_LOCAL_AI_MESSAGE } from '../shared/storeEdition.js'
import { isMicrosoftStorePackage } from '../shared/updateChannel.js'

function storePackage(): boolean {
  return isMicrosoftStorePackage(process.windowsStore, process.execPath)
}

const UNAVAILABLE_MESSAGE = 'Voice Cloning setup is temporarily unavailable.'

const PRO_MESSAGE = 'AI Voice Clip Cloning requires Pro.'

type ComponentView = {
  status: AiComponentStatus
  distribution: 'website' | 'microsoft-store'
  progressPercent: number | null
  stage: string | null
  error: string | null
  canDownload: boolean
  canChooseFile: boolean
  requiresPro: boolean
  setupUnavailable: boolean
  updateAvailable: boolean
  runtime: RuntimeInstallState
  downloadBytes: number
  requiredFreeBytes: number
}

let view: ComponentView = {
  status: 'missing',
  distribution: 'website',
  progressPercent: null,
  stage: null,
  error: null,
  canDownload: false,
  canChooseFile: false,
  requiresPro: true,
  setupUnavailable: false,
  updateAvailable: false,
  runtime: 'missing',
  downloadBytes: 0,
  requiredFreeBytes: 0,
}

const installs = new InstallFlight()

function runInstall(operation: (signal: AbortSignal) => Promise<{ ok: boolean; error?: string }>) {
  return installs.run(operation) ?? { ok: false, error: 'Voice Cloning setup is already running.' }
}

function pinFile(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, 'ai-component-pin.json')
  return path.join(process.env.APP_ROOT || path.join(import.meta.dirname, '..'), 'shared', 'aiComponentPin.json')
}

function paidPro(): boolean {
  const snapshot = currentLicenseSnapshot()
  return snapshot.access === 'license' && snapshot.isPro
}

function publish(getWindow: () => BrowserWindow | null, next: Partial<ComponentView>): ComponentView {
  view = { ...view, ...next }
  const window = getWindow()
  if (window && !window.isDestroyed()) window.webContents.send('ai-component:state', view)
  return view
}

function refresh(getWindow: () => BrowserWindow | null): ComponentView {
  const store = storePackage()
  if (store) {
    return publish(getWindow, {
      status: 'missing',
      distribution: 'microsoft-store',
      progressPercent: null,
      stage: null,
      error: null,
      canDownload: false,
      canChooseFile: false,
      requiresPro: false,
      setupUnavailable: false,
      updateAvailable: false,
      runtime: 'missing',
      downloadBytes: 0,
      requiredFreeBytes: 0,
    })
  }
  const pin = readAiComponentPin(pinFile())
  const dir = componentDirectory(localAppDataDirectory(app.getPath('appData')))
  const bundled = app.isPackaged && componentFilesReady(bundledRuntimeDirectory(process.resourcesPath))
  const inspected = inspectInstalledRuntime(dir, pin)
  const runtime: RuntimeInstallState = bundled ? 'ready' : inspected.state
  const installed = runtime === 'ready' || runtime === 'update'
  const downloadReady = pinIsPublishable(pin) && downloadUrlAllowed(pin.url, pin.archiveName)
  const policy = voiceEngineInstallPolicy({
    packaged: app.isPackaged,
    windowsStore: store,
    paidPro: paidPro(),
    downloadReady,
  })
  const installing = view.status === 'installing'
  const status: AiComponentStatus = installing
    ? 'installing'
    : runtime === 'repair'
      ? 'failed'
      : installed
        ? 'installed'
        : view.status === 'failed'
          ? 'failed'
          : 'missing'
  const error = installing
    ? view.error
    : runtime === 'repair'
      ? inspected.error
      : installed
        ? null
        : view.error
  return publish(getWindow, {
    status,
    distribution: store ? 'microsoft-store' : 'website',
    error,
    stage: installing ? view.stage : null,
    canDownload: policy.canDownload && runtime !== 'ready',
    canChooseFile: policy.canChooseFile && currentLicenseSnapshot().access !== 'free',
    requiresPro: policy.requiresPro,
    setupUnavailable: policy.setupUnavailable,
    updateAvailable: runtime === 'update',
    runtime,
    downloadBytes: pin.bytes,
    requiredFreeBytes: pin.minFreeBytes,
    progressPercent: installing ? view.progressPercent : null,
  })
}

function stopCanceled(getWindow: () => BrowserWindow | null): { ok: false; error: string } {
  view = { ...view, status: 'missing', error: null, stage: null, progressPercent: null }
  const next = refresh(getWindow)
  if (next.status !== 'installed') {
    publish(getWindow, { status: 'missing', error: 'Installation canceled.', stage: null, progressPercent: null })
  }
  return { ok: false, error: 'Installation canceled.' }
}

async function installFromFile(
  archivePath: string,
  getWindow: () => BrowserWindow | null,
  signal: AbortSignal,
  afterDownload: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const pin = readAiComponentPin(pinFile())
  let lastError = 'Voice Cloning could not be installed.'
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (signal.aborted) return stopCanceled(getWindow)
    const result = await installVerifiedArchive({
      archivePath,
      componentDir: componentDirectory(localAppDataDirectory(app.getPath('appData'))),
      pin,
      windowsStore: storePackage(),
      signal,
      activate: replaceAiWorkerRuntime,
      onProgress: (progress) => {
        const scaled = afterDownload ? 70 + Math.round(progress.percent * 0.3) : progress.percent
        publish(getWindow, {
          status: 'installing',
          progressPercent: scaled,
          stage: attempt > 1 ? `${progress.stage} (try ${attempt} of 3)` : progress.stage,
          error: null,
        })
      },
    })
    if (result.ok) {
      publish(getWindow, { status: 'installed', progressPercent: 100, stage: null, error: null })
      refresh(getWindow)
      return { ok: true }
    }
    lastError = result.error
    if (/cancel/i.test(lastError) || signal.aborted) return stopCanceled(getWindow)
    if (/checksum|wrong size|not enough storage|could not check free storage|free before it can be installed/i.test(lastError)) break
  }
  console.error('[ai-component]', lastError)
  const message = customerInstallError(lastError)
  publish(getWindow, { status: 'failed', error: message, stage: null, progressPercent: null })
  return { ok: false, error: message }
}

async function requirePaidPro(): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await revalidateStoredLicenseBeforeDownload()
  } catch (error) {
    console.error('[ai-component] license revalidation failed', error)
  }
  if (!paidPro()) return { ok: false, error: PRO_MESSAGE }
  return { ok: true }
}

export function registerAiComponentIpc(getWindow: () => BrowserWindow | null): void {
  refresh(getWindow)

  ipcMain.handle('ai-component:getState', () => refresh(getWindow))

  ipcMain.handle('ai-component:cancel', () => {
    installs.cancel()
    if (view.status === 'installing') return stopCanceled(getWindow)
    return { ok: true }
  })

  ipcMain.handle('ai-component:choose-file', async () => {
    if (storePackage()) return { ok: false, error: STORE_LOCAL_AI_MESSAGE }
    if (app.isPackaged) {
      return { ok: false, error: UNAVAILABLE_MESSAGE }
    }
    if (currentLicenseSnapshot().access === 'free') {
      return { ok: false, error: PRO_MESSAGE }
    }
    return runInstall(async (signal) => {
      const window = getWindow()
      const picked = window
        ? await dialog.showOpenDialog(window, {
            title: 'Choose a local Voice Cloning package',
            filters: [{ name: 'Package', extensions: ['tar'] }],
            properties: ['openFile'],
          })
        : await dialog.showOpenDialog({
            title: 'Choose a local Voice Cloning package',
            filters: [{ name: 'Package', extensions: ['tar'] }],
            properties: ['openFile'],
          })
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, error: 'Installation canceled.' }
      const entitlement = await requirePaidPro()
      if (!entitlement.ok && currentLicenseSnapshot().access !== 'development') return entitlement
      return installFromFile(picked.filePaths[0], getWindow, signal, false)
    })
  })

  ipcMain.handle('ai-component:download', async () => {
    if (storePackage()) {
      refresh(getWindow)
      return { ok: false, error: STORE_LOCAL_AI_MESSAGE }
    }
    return runInstall(async (signal) => {
      const fail = (error: string) => {
        const failed = { status: 'failed' as const, error, stage: null, progressPercent: null }
        publish(getWindow, failed)
        try {
          refresh(getWindow)
        } catch (refreshError) {
          console.error('[ai-component]', refreshError)
        }
        if (view.status !== 'failed' || view.error !== error) publish(getWindow, failed)
        return { ok: false as const, error }
      }
      let pin: ReturnType<typeof readAiComponentPin>
      let componentDir: string
      try {
        pin = readAiComponentPin(pinFile())
        componentDir = componentDirectory(localAppDataDirectory(app.getPath('appData')))
        const decision = voiceDownloadDecision({
          alreadyInstalling: false,
          runtime: inspectInstalledRuntime(componentDir, pin).state,
        })
        if (decision === 'already-installed') {
          refresh(getWindow)
          return { ok: true }
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        console.error('[ai-component]', detail)
        return fail(customerInstallError(detail))
      }
      publish(getWindow, {
        status: 'installing',
        progressPercent: 0,
        stage: PREPARING_DOWNLOAD_STAGE,
        error: null,
      })
      try {
        const entitlement = await requirePaidPro()
        if (!entitlement.ok) return fail(entitlement.error)
        if (!downloadUrlAllowed(pin.url, pin.archiveName) || !pin.url) {
          return fail(UNAVAILABLE_MESSAGE)
        }
        const destination = path.join(app.getPath('temp'), pin.archiveName)
        const storage = voiceCloningStorageDecision({
          tempDir: path.dirname(destination),
          componentDir,
          archiveBytes: pin.bytes,
          downloadedBytes: partialArchiveBytes(destination, pin.bytes),
          minFreeBytes: pin.minFreeBytes,
          freeBytes: freeBytesAt,
        })
        if (!storage.startDownload) return fail(storage.error ?? 'Could not check free storage for Voice Cloning. Confirm the drive where it installs is available, then try again.')
        if (signal.aborted) return stopCanceled(getWindow)
        publish(getWindow, { status: 'installing', progressPercent: 0, stage: 'Downloading Voice Cloning', error: null })
        try {
          try {
            await downloadArchive(pin.url, destination, pin.bytes, signal, (percent) => {
              publish(getWindow, {
                status: 'installing',
                progressPercent: Math.round(percent * 0.7),
                stage: 'Downloading Voice Cloning',
              })
            })
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            if (/cancel/i.test(detail) || signal.aborted) return stopCanceled(getWindow)
            console.error('[ai-component]', detail)
            const message = customerInstallError(detail)
            publish(getWindow, { status: 'failed', error: message, stage: null, progressPercent: null })
            return { ok: false, error: message }
          }
          if (signal.aborted) return stopCanceled(getWindow)
          return await installFromFile(destination, getWindow, signal, true)
        } finally {
          rmSync(destination, { force: true })
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        console.error('[ai-component]', detail)
        return fail(customerInstallError(detail))
      }
    })
  })
}
