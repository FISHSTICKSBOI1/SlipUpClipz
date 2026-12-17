import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canHideToTray, restoreMainWindow, shouldQuitAfterLastWindow } from './windowLifecycle.ts'

test('close and last-window quit require a live tray to keep Windows running', () => {
  for (const [quitting, setting, tray, hide] of [
    [false, true, false, false], [false, false, true, false],
    [true, true, true, false], [false, true, true, true],
  ]) {
    assert.equal(canHideToTray(quitting, setting, tray), hide)
    assert.equal(shouldQuitAfterLastWindow('win32', hide), !hide)
  }
  assert.equal(shouldQuitAfterLastWindow('darwin', false), false)
})

test('activate and second instance cannot restore or create during quit', t => {
  const show = t.mock.fn()
  const create = t.mock.fn()
  for (const hasWindow of [true, false]) {
    restoreMainWindow({ quitting: true, ready: true, hasWindow, show, create })
  }
  restoreMainWindow({ quitting: false, ready: false, hasWindow: false, show, create })
  assert.equal(show.mock.callCount(), 0)
  assert.equal(create.mock.callCount(), 0)
  restoreMainWindow({ quitting: false, ready: true, hasWindow: true, show, create })
  restoreMainWindow({ quitting: false, ready: true, hasWindow: false, show, create })
  assert.equal(show.mock.callCount(), 1)
  assert.equal(create.mock.callCount(), 1)
})
