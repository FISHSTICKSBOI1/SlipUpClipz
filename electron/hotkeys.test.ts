import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHotkeyController } from './hotkeysController.js'

test('global shortcuts report conflicts and quit cleanup unregisters owned bindings', t => {
  const callbacks = new Map<string, () => void>()
  const unregister = t.mock.fn((key: string) => callbacks.delete(key))
  const hotkeys = createHotkeyController({
    globalShortcut: {
      register(key: string, action: () => void) {
        if (key === 'Alt+F9') return false
        callbacks.set(key, action)
        return true
      },
      unregister,
    },
    hasProLicense: () => true,
    getSettings: () => ({ clipHotkey: 'Ctrl+F8', globalHotkeysEnabled: true }),
  })
  const send = t.mock.fn()
  const window = { isDestroyed: () => false, webContents: { send } } as never
  const clip = 'CommandOrControl+F8'
  assert.equal(hotkeys.registerClipHotkey(window), true)
  assert.deepEqual(hotkeys.syncGlobalHotkeys(window, [clip, 'Alt+F9', 'Alt+F10', 'Alt+F10']
    .map(accelerator => ({ accelerator, clipId: 'sound' }))), {
    registered: 1, failed: [clip, 'Alt+F9', 'Alt+F10'],
  })
  callbacks.get(clip)?.()
  callbacks.get('Alt+F10')?.()
  assert.deepEqual(send.mock.calls.map(call => call.arguments), [['recorder:clipTriggered'], ['hotkey:trigger', 'sound']])
  hotkeys.unregisterAllHotkeys()
  hotkeys.unregisterAllHotkeys()
  assert.equal(callbacks.size, 0)
  assert.deepEqual(unregister.mock.calls.map(call => call.arguments), [[clip], ['Alt+F10']])
})
