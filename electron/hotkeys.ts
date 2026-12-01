import { globalShortcut } from 'electron'
import { isProLicense } from './license.js'
import { getLicense, getSettings } from './store.js'
import { createHotkeyController } from './hotkeysController.js'
export { hotkeyToAccelerator } from './hotkeysController.js'

export const {
  getClipHotkeyAccelerator,
  unregisterClipHotkey,
  registerClipHotkey,
  unregisterAllHotkeys,
  syncGlobalHotkeys,
} = createHotkeyController({
  globalShortcut, getSettings, hasProLicense: () => isProLicense(getLicense()),
})
