import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export type RecoveryEntry = { body?: string; jobId?: string; cancelPending?: true; cancelRetryAt?: number; uploadExpiresAt?: number }
export type CloudRecovery = {
  read: (account: string) => Promise<RecoveryEntry | null>
  write: (account: string, entry: RecoveryEntry) => Promise<void>
  clear: (account: string) => Promise<void>
}

type Encryption = {
  isEncryptionAvailable: () => boolean
  encryptString: (plaintext: string) => Buffer
  decryptString: (ciphertext: Buffer) => string
}

const id = /^[a-zA-Z0-9_-]{1,100}$/

function validate(input: unknown): RecoveryEntry {
  if (!input || typeof input !== 'object') throw new Error('Invalid recovery entry')
  const value = input as RecoveryEntry
  if ((value.body === undefined ? !value.jobId : typeof value.body !== 'string' || Buffer.byteLength(value.body) > 4096)
    || (value.jobId !== undefined && (typeof value.jobId !== 'string' || !id.test(value.jobId)))
    || (value.cancelPending !== undefined && (value.cancelPending !== true || !value.jobId))
    || (value.cancelRetryAt !== undefined && (!value.cancelPending || !Number.isSafeInteger(value.cancelRetryAt) || value.cancelRetryAt <= 0))
    || (value.uploadExpiresAt !== undefined && (!value.body || !Number.isSafeInteger(value.uploadExpiresAt) || value.uploadExpiresAt <= 0))) {
    throw new Error('Invalid recovery entry')
  }
  if (value.body !== undefined) {
    const request = JSON.parse(value.body)
    const { idempotencyKey, referenceId, consentId, text, refText } = request
    if ([idempotencyKey, referenceId, consentId].some(key => typeof key !== 'string' || !id.test(key))
      || typeof text !== 'string' || !text.trim() || text.length > 500
      || typeof refText !== 'string' || !refText.trim() || refText.length > 300
      || Object.keys(request).length !== 5) throw new Error('Invalid recovery request')
  }
  return { body: value.body, jobId: value.jobId, cancelPending: value.cancelPending,
    cancelRetryAt: value.cancelRetryAt, uploadExpiresAt: value.uploadExpiresAt }
}

/**
 * One journal per authenticated account. Use in the Electron single-instance
 * main process with OS-backed safeStorage and a private app data directory.
 */
export function createCloudRecovery(directory: string, encryption: Encryption): CloudRecovery {
  const filename = (account: string) => join(directory, createHash('sha256').update(account).digest('hex') + '.journal')
  function checkEncryption() {
    if (!encryption.isEncryptionAvailable()) throw new Error('Recovery encryption unavailable')
  }
  return {
    async read(account) {
      checkEncryption()
      let handle
      try {
        handle = await open(filename(account), 'r')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      }
      try {
        const buffer = Buffer.alloc(16 * 1024 + 1)
        let size = 0
        while (size < buffer.length) {
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
          if (bytesRead === 0) break
          size += bytesRead
        }
        if (!size || size === buffer.length) throw new Error('Invalid recovery journal')
        const data = JSON.parse(encryption.decryptString(buffer.subarray(0, size)))
        if (data.version !== 1 || data.account !== account) throw new Error('Invalid recovery account')
        return validate(data.entry)
      } finally {
        await handle.close()
      }
    },
    async write(account, entry) {
      checkEncryption()
      const bytes = encryption.encryptString(JSON.stringify({ version: 1, account, entry: validate(entry) }))
      if (!bytes.length || bytes.length > 16 * 1024) throw new Error('Invalid encrypted journal')
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const target = filename(account)
      const pending = join(directory, randomUUID() + '.pending')
      const handle = await open(pending, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(bytes)
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(pending, target)
      } finally {
        await unlink(pending).catch(() => {})
      }
    },
    async clear(account) {
      await unlink(filename(account)).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    },
  }
}
