export function canHideToTray(quitting: boolean, closeToTray: boolean, trayActive: boolean) {
  return !quitting && closeToTray && trayActive
}

export function shouldQuitAfterLastWindow(platform: NodeJS.Platform, hideToTray: boolean) {
  return platform !== 'darwin' && !hideToTray
}

export function restoreMainWindow({ quitting, ready, hasWindow, show, create }: {
  quitting: boolean
  ready: boolean
  hasWindow: boolean
  show: () => void
  create: () => void
}) {
  if (quitting) return
  if (hasWindow) show()
  else if (ready) create()
}
