export function isMicrosoftStoreApp(): boolean {
  return window.electronAPI?.distribution === 'microsoft-store'
}
