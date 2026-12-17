import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { CloudRefresh, CloudRefreshStore } from './cloudAiAuth.ts'
import { CloudDesktopError } from './cloudAiClient.ts'

type SafeStorage = {
  isEncryptionAvailable: () => boolean
  encryptString: (text: string) => Buffer
  decryptString: (data: Buffer) => string
  getSelectedStorageBackend?: () => string
}

function validRefresh(record: unknown): record is CloudRefresh {
  if (!record || typeof record !== 'object') return false
  const { account, token } = record as Partial<CloudRefresh>
  return typeof account === 'string' && /^[a-f0-9]{64}$/.test(account)
    && typeof token === 'string' && /^[\x21-\x7e]{1,4096}$/.test(token)
}

export function cloudEncryption(storage: SafeStorage) {
  return {
    isEncryptionAvailable: () => storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text',
    encryptString: (text: string) => storage.encryptString(text),
    decryptString: (data: Buffer) => storage.decryptString(data),
  }
}

export function createCloudRefreshStore(directory: string, storage: SafeStorage): CloudRefreshStore {
  const target = join(directory, 'session')
  const encryption = cloudEncryption(storage)
  const maxBytes = 16 * 1024
  function requireEncryption() {
    try {
      if (encryption.isEncryptionAvailable()) return
    } catch { /* OS-backed secure storage may be unavailable. */ }
    throw new CloudDesktopError('secure_storage_unavailable')
  }
  return {
    checkAvailable: requireEncryption,
    async read() {
      let file
      try { file = await open(target, 'r') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      try {
        requireEncryption()
        const buffer = Buffer.alloc(maxBytes + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
          if (!bytesRead) break
          length += bytesRead
        }
        try {
          if (length === 0 || length > maxBytes) throw new Error('Invalid Cloud AI session size')
          const data = JSON.parse(encryption.decryptString(buffer.subarray(0, length)))
          if (data?.version !== 1 || !validRefresh(data.record)) throw new Error('Invalid Cloud AI session')
          return { account: data.record.account, token: data.record.token }
        } catch {
          requireEncryption()
          throw new CloudDesktopError('saved_sign_in_unreadable')
        }
      } finally {
        await file.close()
      }
    },
    async write(record, signal) {
      requireEncryption()
      signal?.throwIfAborted()
      if (!validRefresh(record)) throw new Error('Invalid Cloud AI session')
      const bytes = encryption.encryptString(JSON.stringify({ version: 1, record }))
      if (!bytes.length || bytes.length > maxBytes) throw new Error('Invalid Cloud AI session')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const pending = join(directory, randomUUID() + '.pending')
      const file = await open(pending, 'wx', 0o600)
      try {
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally {
          await file.close()
        }
        signal?.throwIfAborted()
        await rename(pending, target)
      } finally {
        await unlink(pending).catch(() => {})
      }
    },
    async clear() {
      await unlink(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    },
  }
}
