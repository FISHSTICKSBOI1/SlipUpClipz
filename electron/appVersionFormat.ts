/**
 * Store Identity 1.0.6.0 is the package version. Customers still see the public
 * version, 0.1.6. Other versions pass through unchanged.
 */
export function publicVersionFromStorePackage(version: string): string {
  const match = /^1\.0\.(\d+)(?:\.0)?$/.exec(version.trim())
  return match ? `0.1.${match[1]}` : version.trim() || '0.0.0'
}

/** Shown version. Unpackaged builds are marked so they are not mistaken for a release. */
export function formatDisplayedVersion(version: string, packaged: boolean): string {
  const base = version.trim() || '0.0.0'
  if (packaged) return base
  return base.endsWith('-dev') ? base : `${base}-dev`
}
