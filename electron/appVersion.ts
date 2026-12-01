import { app } from 'electron'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDisplayedVersion, publicVersionFromStorePackage } from './appVersionFormat.js'
import { isMicrosoftStorePackage } from '../shared/updateChannel.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(__dirname, '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    return pkg.version?.trim() || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Packaged builds use Electron's embedded version. Dev builds read package.json. */
export function getDisplayedAppVersion(): string {
  if (!app.isPackaged) return formatDisplayedVersion(readPackageVersion(), false)
  const packagedVersion = app.getVersion()
  const shown = isMicrosoftStorePackage(process.windowsStore, process.execPath)
    ? publicVersionFromStorePackage(packagedVersion)
    : packagedVersion
  return formatDisplayedVersion(shown, true)
}
