import { createHash, randomUUID } from 'node:crypto'
import { MAX_REFERENCE_TEXT_CHARS, MAX_WAV_BYTES, referenceDurationMsAllowed } from '../shared/aiReference.ts'

export type CloudJobStatus = 'queued' | 'running' | 'succeeded' | 'cancelled' | 'failed'
type CloudJob = { id: string; status: CloudJobStatus; reservedCredits: number; chargedCredits: number }
type CloudSession = { token: string; expiresAt: number }
type ReferenceGrant = { referenceId: string; consentId: string; sha256: string; expiresAt: number }
type Request = {
  path: string
  method: 'GET' | 'POST' | 'DELETE'
  headers: { authorization: string; 'Content-Type'?: string }
  body?: string
  signal: AbortSignal
}
type Options = {
  enabled?: boolean
  session: () => CloudSession | null
  request: (request: Request) => Promise<Response>
  // These are trusted, authenticated ports. No upload or consent route exists yet.
  authorizeReference: (session: CloudSession, digest: string, signal: AbortSignal) => Promise<ReferenceGrant>
  stageReference: (session: CloudSession, grant: ReferenceGrant, audio: Uint8Array, signal: AbortSignal) => Promise<void>
  releaseUnclaimed: (session: CloudSession, grant: ReferenceGrant, signal: AbortSignal) => Promise<void>
}

export class CloudDesktopError extends Error {
  readonly code: string
  readonly status?: number

  constructor(code: string, status?: number) {
    super(code)
    this.code = code
    this.status = status
  }
}

function requireValue(value: unknown, code: string): asserts value {
  if (!value) throw new CloudDesktopError(code)
}

function identifier(value: unknown): string {
  requireValue(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value), 'invalid_identifier')
  return value
}

function creditCount(value: unknown): number {
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, 'invalid_response')
  return value
}

function jobView(payload: unknown, expectedId?: string): CloudJob {
  requireValue(payload && typeof payload === 'object', 'invalid_response')
  const job = payload as Record<string, unknown>
  const id = identifier(job.id)
  requireValue(expectedId === undefined || expectedId === id, 'invalid_response')
  const status = job.status
  requireValue(status === 'queued' || status === 'running' || status === 'succeeded'
    || status === 'cancelled' || status === 'failed', 'invalid_response')
  const reservedCredits = creditCount(job.reservedCredits)
  const chargedCredits = creditCount(job.chargedCredits)
  const active = status === 'queued' || status === 'running'
  requireValue((active ? reservedCredits > 0 : reservedCredits === 0)
    && (status === 'succeeded' ? chargedCredits > 0 : chargedCredits === 0), 'invalid_response')
  return { id, status, reservedCredits, chargedCredits }
}

function wavBytes(input: unknown, reference: boolean) {
  requireValue(input instanceof Uint8Array && input.length > 44 && input.length % 2 === 0
    && input.length <= (reference ? MAX_WAV_BYTES : 12 * 1024 * 1024), 'invalid_audio')
  const copy = Buffer.from(input)
  requireValue(copy.toString('ascii', 0, 4) === 'RIFF' && copy.readUInt32LE(4) === copy.length - 8
    && copy.toString('ascii', 8, 16) === 'WAVEfmt ' && copy.readUInt32LE(16) === 16
    && copy.readUInt16LE(20) === 1 && copy.readUInt16LE(22) === 1
    && copy.readUInt32LE(24) === 24_000 && copy.readUInt32LE(28) === 48_000
    && copy.readUInt16LE(32) === 2 && copy.readUInt16LE(34) === 16
    && copy.toString('ascii', 36, 40) === 'data' && copy.readUInt32LE(40) === copy.length - 44,
  'invalid_audio')
  requireValue(!reference || referenceDurationMsAllowed((copy.length - 44) / 48), 'invalid_audio')
  return copy
}

function text(value: unknown, max: number) {
  requireValue(typeof value === 'string' && value.trim() && value.trim().length <= max, 'invalid_request')
  return value.trim()
}

async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, timeout = 5000): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new CloudDesktopError('cloud_timeout'))
          controller.abort()
        }, timeout)
      }),
      Promise.resolve().then(() => run(controller.signal)),
    ])
  } catch (error) {
    if (error instanceof CloudDesktopError) throw error
    throw new CloudDesktopError('cloud_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

async function readBounded(response: Response, max: number, signal: AbortSignal) {
  const declared = response.headers.get('Content-Length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) {
    void response.body?.cancel().catch(() => {})
    throw new CloudDesktopError('invalid_response')
  }
  const reader = response.body?.getReader()
  requireValue(reader, 'invalid_response')
  const chunks: Uint8Array[] = []
  let size = 0
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    requireValue(!signal.aborted, 'cloud_timeout')
    while (true) {
      const { value, done } = await reader.read()
      requireValue(!signal.aborted, 'cloud_timeout')
      if (done) break
      size += value.length
      requireValue(size <= max, 'invalid_response')
      chunks.push(value)
    }
    requireValue(declared === null || size === Number(declared), 'invalid_response')
    return Buffer.concat(chunks, size)
  } finally {
    signal.removeEventListener('abort', abort)
    abort()
    reader.releaseLock()
  }
}

/** Privileged request boundary. It has no URL, fetch implementation or IPC registration. */
export function createCloudAiClient(options: Options) {
  let submitting = false
  let submissionUnconfirmed = false

  function currentSession() {
    requireValue(options.enabled === true, 'cloud_unavailable')
    const session = options.session()
    requireValue(session && typeof session.token === 'string'
      && /^[\x21-\x7e]{1,4096}$/.test(session.token) && Number.isFinite(session.expiresAt)
      && session.expiresAt > Date.now(), 'unauthenticated')
    return { ...session }
  }

  async function send(session: CloudSession, method: Request['method'], path: string, body?: string, audio = false) {
    return bounded(async signal => {
      const response = await options.request({
        path, method, body, signal,
        headers: { authorization: `Bearer ${session.token}`, ...(body && { 'Content-Type': 'application/json' }) },
      })
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {})
        throw new CloudDesktopError('cloud_request_rejected', response.status)
      }
      const expected = audio ? 'audio/wav' : 'application/json'
      if (response.headers.get('Content-Type')?.split(';')[0]?.trim() !== expected) {
        void response.body?.cancel().catch(() => {})
        throw new CloudDesktopError('invalid_response')
      }
      const bytes = await readBounded(response, audio ? 12 * 1024 * 1024 : 4096, signal)
      return audio ? wavBytes(bytes, false) : JSON.parse(bytes.toString('utf8')) as unknown
    })
  }

  const jobPath = (id: string) => `/cloud-ai/jobs/${identifier(id)}`

  return {
    async balance() {
      const payload = await send(currentSession(), 'GET', '/cloud-ai/balance') as { available?: unknown; reserved?: unknown }
      return { available: creditCount(payload?.available), reserved: creditCount(payload?.reserved) }
    },
    async submit(input: { consent: boolean; audioWav: Uint8Array; text: string; refText: string }) {
      const session = currentSession()
      requireValue(input?.consent === true, 'cloud_consent_required')
      requireValue(!submissionUnconfirmed, 'submission_unconfirmed')
      requireValue(!submitting, 'submission_in_progress')
      const audio = wavBytes(input.audioWav, true)
      const target = text(input.text, 500)
      const transcript = text(input.refText, MAX_REFERENCE_TEXT_CHARS)
      const digest = createHash('sha256').update(audio).digest('hex')
      submitting = true
      let grant: ReferenceGrant | undefined
      let admissionAttempted = false
      const stillAuthorized = () => requireValue(currentSession().token === session.token, 'unauthenticated')
      try {
        grant = await bounded(signal => options.authorizeReference(session, digest, signal))
        const approved = grant
        requireValue(approved?.sha256 === digest && Number.isFinite(approved.expiresAt)
          && approved.expiresAt > Date.now(), 'verified_permission_required')
        identifier(approved.referenceId)
        identifier(approved.consentId)
        const body = JSON.stringify({
          idempotencyKey: randomUUID(), referenceId: approved.referenceId, consentId: approved.consentId,
          text: target, refText: transcript,
        })
        requireValue(Buffer.byteLength(body) <= 4096, 'invalid_request')
        stillAuthorized()
        requireValue(approved.expiresAt > Date.now(), 'verified_permission_required')
        await bounded(signal => options.stageReference(session, approved, audio, signal))
        stillAuthorized()
        requireValue(approved.expiresAt > Date.now(), 'verified_permission_required')
        admissionAttempted = true
        try {
          return jobView(await send(session, 'POST', '/cloud-ai/jobs', body))
        } catch (error) {
          if (error instanceof CloudDesktopError && error.status && error.status >= 400 && error.status < 500) {
            // The backend rejected admission. Release only if the reference is still unclaimed.
            admissionAttempted = false
            throw error
          }
          try {
            stillAuthorized()
            return jobView(await send(session, 'POST', '/cloud-ai/jobs', body))
          } catch {
            // A request may have committed. Never delete its reference or invent a fresh key.
            submissionUnconfirmed = true
            throw new CloudDesktopError('submission_unconfirmed')
          }
        }
      } finally {
        if (grant && !admissionAttempted) {
          const unused = grant
          await bounded(signal => options.releaseUnclaimed(session, unused, signal)).catch(() => {})
        }
        submitting = false
      }
    },
    async status(id: string) {
      return jobView(await send(currentSession(), 'GET', jobPath(id)), id)
    },
    async cancel(id: string) {
      return jobView(await send(currentSession(), 'DELETE', jobPath(id)), id)
    },
    async audio(id: string) {
      return send(currentSession(), 'GET', jobPath(id) + '/audio', undefined, true) as Promise<Uint8Array>
    },
  }
}
