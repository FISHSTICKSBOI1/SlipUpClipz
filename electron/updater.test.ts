// Run with node --experimental-test-module-mocks --import tsx --test electron/updater.test.ts.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mock, test, type TestContext } from 'node:test'
import type { UpdateState } from './updater.js'

const missingChannel = Object.assign(new Error('Cannot find latest.yml in the latest release artifacts'), {
  code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
})
const manualInstallMessage =
  'Newer versions need one manual install. Download it from slipupclipz.com and run it over this one.'

const handlers = new Map<string, () => unknown>()
const autoUpdater = Object.assign(new EventEmitter(), {
  checkForUpdates: async (): Promise<unknown> => assert.fail('Unexpected update check'),
})
mock.module('electron', {
  namedExports: {
    app: { isPackaged: true, getVersion: () => '0.1.6' },
    dialog: { showMessageBox: () => assert.fail('Unexpected update dialog') },
    ipcMain: { handle: (channel: string, handle: () => unknown) => handlers.set(channel, handle) },
    shell: {},
  },
})
mock.module('electron-updater', { namedExports: { autoUpdater } })

let fixtureId = 0

async function fixture(t: TestContext, checkForUpdates = autoUpdater.checkForUpdates) {
  t.mock.method(console, 'error', () => {})
  autoUpdater.removeAllListeners()
  handlers.clear()
  t.mock.method(autoUpdater, 'checkForUpdates', checkForUpdates)
  const { registerUpdaterIpc, setupAutoUpdater }: typeof import('./updater.js') =
    await import(`./updater.ts?fixture=${++fixtureId}`)

  const broadcasts: UpdateState[] = []
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => false,
    webContents: {
      send(channel: string, state: UpdateState) {
        assert.equal(channel, 'updater:state')
        broadcasts.push(state)
      },
    },
  })
  const getWindow = () => window as unknown as Electron.BrowserWindow
  registerUpdaterIpc(getWindow)
  setupAutoUpdater(getWindow)

  return {
    check: async () => await handlers.get('updater:check')!() as UpdateState,
    getState: () => handlers.get('updater:getState')!() as UpdateState,
    start: () => window.emit('ready-to-show'),
    failures: () => broadcasts.filter(({ status }) => status === 'failed').map(({ error }) => error),
  }
}

test('manual check shows the manual-install message on rejection alone', async (t) => {
  const updater = await fixture(t, async () => { throw missingChannel })

  assert.equal((await updater.check()).error, manualInstallMessage)
  assert.deepEqual(updater.failures(), [manualInstallMessage])
})

test('updater error event alone shows the manual-install message', async (t) => {
  const updater = await fixture(t)

  autoUpdater.emit('error', missingChannel)

  assert.deepEqual(updater.failures(), [manualInstallMessage])
  assert.equal(updater.getState().error, manualInstallMessage)
})

test('startup check keeps the manual-install message when the event precedes rejection', async (t) => {
  const updater = await fixture(t, async () => {
    autoUpdater.emit('error', missingChannel)
    throw missingChannel
  })

  updater.start()
  await new Promise<void>((resolve) => setImmediate(resolve))

  assert.deepEqual(updater.failures(), [manualInstallMessage, manualInstallMessage])
  assert.equal(updater.getState().error, manualInstallMessage)
})

test('manual check keeps the manual-install message when rejection precedes the event', async (t) => {
  const updater = await fixture(t, async () => { throw missingChannel })

  const result = await updater.check()
  autoUpdater.emit('error', missingChannel)

  assert.equal(result.error, manualInstallMessage)
  assert.deepEqual(updater.failures(), [manualInstallMessage, manualInstallMessage])
  assert.equal(updater.getState().error, manualInstallMessage)
})

const otherErrors = [
  ['offline', Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' })],
  ['wrong hash', Object.assign(new Error('sha512 checksum mismatch'), { code: 'ERR_CHECKSUM_MISMATCH' })],
  ['timeout', new Error('Request timed out')],
  ['server error', Object.assign(new Error('Cannot find latest.yml: HTTP 500'), { code: 'HTTP_ERROR_500' })],
] as const

for (const [name, error] of otherErrors) {
  test(`${name} keeps its existing error message on both paths`, async (t) => {
    const updater = await fixture(t, async () => {
      autoUpdater.emit('error', error)
      throw error
    })

    assert.equal((await updater.check()).error, error.message)
    assert.deepEqual(updater.failures(), [error.message, error.message])
    assert.equal(updater.getState().error, error.message)
  })
}
