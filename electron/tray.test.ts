import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTrayController } from './trayController.js'

test('tray actions restore, toggle capture and quit, and destroyed tray is inactive', t => {
  class FakeTray {
    menu: { label?: string; click?: () => void }[] = []
    destroyed = false
    setToolTip() {}
    setImage() {}
    on() {}
    setContextMenu(menu: FakeTray['menu']) { this.menu = menu }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true }
  }
  const tray = createTrayController({
    createIcon: () => new FakeTray() as never,
    buildMenu: items => items as never,
    getTrayIconImage: () => ({ isEmpty: () => false }) as never,
    getSettings: () => ({ minimizeToTray: true }),
    quit: () => assert.fail('Expected the installed quit handler'),
  })
  const restore = t.mock.fn()
  const show = t.mock.fn()
  const focus = t.mock.fn()
  const send = t.mock.fn()
  const quit = t.mock.fn()
  tray.setTrayQuitHandler(quit)
  const icon = tray.createTray(() => ({
    isDestroyed: () => false, isMinimized: () => true,
    restore, show, focus, setSkipTaskbar() {}, moveTop() {}, webContents: { send },
  }) as never) as unknown as FakeTray
  assert.equal(tray.isTrayActive(), true)
  assert.deepEqual(icon.menu.map(item => item.label), ['Open SlipUpClipz', 'Start replay buffer', undefined, 'Quit'])
  icon.menu[0].click?.()
  icon.menu[1].click?.()
  tray.setReplayBufferRecording(true)
  assert.equal(icon.menu[1].label, 'Stop replay buffer')
  icon.menu[1].click?.()
  icon.menu[3].click?.()
  for (const action of [restore, show, focus, quit]) assert.equal(action.mock.callCount(), 1)
  assert.deepEqual(send.mock.calls.map(call => call.arguments), Array(2).fill(['tray:command', 'toggle-replay-buffer']))
  icon.destroy()
  assert.equal(tray.isTrayActive(), false)
  tray.destroyTray()
})
