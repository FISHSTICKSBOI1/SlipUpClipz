import { mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { rejectedDownload } from './aiComponent.js'

export function partialArchiveBytes(destination: string, expectedBytes: number): number {
  const size = statSync(`${destination}.partial`, { throwIfNoEntry: false })?.size ?? 0
  return size <= expectedBytes ? size : 0
}

export async function downloadArchive(
  url: string,
  destination: string,
  expectedBytes: number,
  signal: AbortSignal,
  onPercent: (percent: number) => void,
  fetchArchive: typeof fetch = fetch,
): Promise<void> {
  mkdirSync(path.dirname(destination), { recursive: true })
  const partial = `${destination}.partial`
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (signal.aborted) throw new Error('Installation canceled.')
    try {
      let received = partialArchiveBytes(destination, expectedBytes)
      if (received < expectedBytes) {
        const response = await fetchArchive(url, {
          signal,
          redirect: 'follow',
          headers: {
            'Accept-Encoding': 'identity',
            ...(received ? { Range: `bytes=${received}-` } : {}),
          },
        })
        try {
          const announcedBytes = Number(response.headers.get('content-length') || 0)
          const rangeMatches = response.status === 206 && received > 0 &&
            response.headers.get('content-range') === `bytes ${received}-${expectedBytes - 1}/${expectedBytes}`
          const early = rejectedDownload({
            finalUrl: response.url || url,
            announcedBytes,
            expectedBytes: rangeMatches ? expectedBytes - received : expectedBytes,
          })
          if (received && (response.status === 416 || (response.status === 206 && (!rangeMatches || early)))) {
            rmSync(partial, { force: true })
            throw new Error('The download range could not be verified. Restarting the download.')
          }
          if (early || !response.body || (response.status !== 200 && !rangeMatches)) {
            throw new Error(early ?? 'The download could not be completed.')
          }
          if (!rangeMatches) received = 0
          const file = await open(partial, rangeMatches ? 'a' : 'w')
          const reader = response.body.getReader()
          try {
            onPercent(Math.round((received / expectedBytes) * 100))
            while (true) {
              const { done, value } = await readDownloadChunk(reader, signal)
              if (done) break
              if (!value) continue
              if (received + value.byteLength > expectedBytes) {
                await file.truncate(0)
                throw new Error('The download exceeded the expected size.')
              }
              await file.writeFile(value)
              received += value.byteLength
              onPercent(Math.round((received / expectedBytes) * 100))
            }
          } finally {
            reader.releaseLock()
            await file.close()
          }
        } finally {
          void response.body?.cancel().catch(() => undefined)
        }
      }
      if (signal.aborted) throw new Error('Installation canceled.')
      if (received !== expectedBytes) throw new Error('The download stopped before it finished.')
      renameSync(partial, destination)
      return
    } catch (error) {
      lastError = error
    }
  }
  if (signal.aborted) throw new Error('Installation canceled.')
  throw lastError instanceof Error ? lastError : new Error('The download could not be completed.')
}

const DOWNLOAD_STALL_MS = 120_000

function readDownloadChunk(
  reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }> },
  signal: AbortSignal,
): Promise<{ done: boolean; value?: Uint8Array }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Installation canceled.'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      reject(new Error('The download stopped before it finished.'))
    }, DOWNLOAD_STALL_MS)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(new Error('Installation canceled.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      (result) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}
