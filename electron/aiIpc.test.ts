import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { STORE_LOCAL_AI_MESSAGE } from '../shared/storeEdition.js'

test('cancel ignores unknown requests, preserves the Store guard, and uses the replacement worker', async (t) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  t.mock.module('electron', {
    namedExports: {
      app: { isPackaged: false, getPath: () => import.meta.dirname },
      ipcMain: {
        handle(name: string, handler: (...args: unknown[]) => unknown) {
          handlers.set(name, handler)
        },
      },
    },
  })
  t.mock.module('./license.ts', { namedExports: { isProLicense: () => true } })
  t.mock.module('./store.ts', { namedExports: { getLicense: () => null } })
  const { registerAiVoiceIpc } = await import('./aiVoice.js')
  const { getAiWorker, replaceAiWorkerRuntime } = await import('./aiWorker.js')
  const initial = getAiWorker()
  const oldCancel = t.mock.method(initial, 'cancelOwnedGeneration', async () => 'stopped' as const)
  registerAiVoiceIpc(() => ({ webContents: { id: 1 } }) as BrowserWindow)
  const cancel = handlers.get('ai:cancel')
  assert.ok(cancel)
  const event = { sender: { id: 1 } }
  const input = { requestId: 'gen-unknown' }
  const originalStore = Object.getOwnPropertyDescriptor(process, 'windowsStore')
  try {
    Object.defineProperty(process, 'windowsStore', { configurable: true, value: true })
    assert.deepEqual(await cancel(event, input), {
      stopped: false, message: STORE_LOCAL_AI_MESSAGE,
    })
    Object.defineProperty(process, 'windowsStore', { configurable: true, value: false })
    assert.deepEqual(await cancel(event, input), { stopped: true })
    assert.equal(oldCancel.mock.callCount(), 0)
  } finally {
    if (originalStore) Object.defineProperty(process, 'windowsStore', originalStore)
    else Reflect.deleteProperty(process, 'windowsStore')
  }
  const swap = t.mock.fn()
  await replaceAiWorkerRuntime(swap)
  assert.equal(swap.mock.callCount(), 1)
  assert.notEqual(getAiWorker(), initial)
})
