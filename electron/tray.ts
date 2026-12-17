import { Menu, Tray, app } from 'electron'
import { getTrayIconImage } from './appIcon.js'
import { getSettings } from './store.js'
import { createTrayController } from './trayController.js'

export const {
  showMainWindow,
  setReplayBufferRecording,
  setTrayQuitHandler,
  createTray,
  destroyTray,
  shouldMinimizeToTray,
  isTrayActive,
} = createTrayController({
  createIcon: image => new Tray(image), buildMenu: items => Menu.buildFromTemplate(items),
  getTrayIconImage, quit: () => app.quit(), getSettings,
})
