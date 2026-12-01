/**
 * Store packages carry the independent public version in package metadata.
 * Keep the numeric mapping for packages built before the metadata was added.
 */
export function publicVersionFromStorePackage(version: string, publicVersion = ''): string {
  const embedded = publicVersion.trim()
  if (/^\d+\.\d+\.\d+$/.test(embedded)) return embedded
  const match = /^1\.0\.(\d+)(?:\.0)?$/.exec(version.trim())
  return match ? `0.1.${match[1]}` : version.trim() || '0.0.0'
}

/** Shown version. Unpackaged builds are marked so they are not mistaken for a release. */
export function formatDisplayedVersion(version: string, packaged: boolean): string {
  const base = version.trim() || '0.0.0'
  if (packaged) return base
  return base.endsWith('-dev') ? base : `${base}-dev`
}
