import { createHash, randomUUID } from 'node:crypto'
import { MAX_REFERENCE_TEXT_CHARS, MAX_WAV_BYTES, referenceDurationMsAllowed } from '../shared/aiReference.ts'
import type { CloudRecovery, RecoveryEntry } from './cloudAiRecovery.ts'

export type CloudJobStatus = 'queued' | 'starting' | 'running' | 'succeeded' | 'cancelled' | 'failed' | 'expired'
export type CloudJob = {
  id: string
  status: CloudJobStatus
  reservedCredits: number
  chargedCredits: number
  createdAt?: number
  updatedAt?: number
  outputExpiresAt?: number
  retryAfterMs?: number
  error?: string
}
// The account is an immutable subject from the trusted session issuer.
type CloudSession = { token: string; expiresAt: number; account?: string }
type ReferenceGrant = { referenceId: string; consentId: string; sha256: string; expiresAt: number }
export type CloudRequest = {
  path: string
  method: 'GET' | 'POST' | 'DELETE'
  headers: { authorization: string; 'Content-Type'?: string }
  body?: string | Uint8Array
  signal: AbortSignal
}
type Options = {
  enabled?: boolean
  session: () => CloudSession | null
  request: (request: CloudRequest) => Promise<Response>
  recovery?: CloudRecovery
  // These are trusted, authenticated ports. No upload or consent route exists yet.
  authorizeReference: (session: CloudSession, digest: string, signal: AbortSignal) => Promise<ReferenceGrant>
  stageReference: (session: CloudSession, grant: ReferenceGrant, audio: Uint8Array, signal: AbortSignal) => Promise<void>
  releaseUnclaimed: (session: CloudSession, grant: ReferenceGrant, signal: AbortSignal) => Promise<void>
}

export class CloudDesktopError extends Error {
  readonly code: string
  readonly status?: number
  readonly retryAfterMs?: number

  constructor(code: string, status?: number, retryAfterMs?: number) {
    super(code)
    this.code = code
    this.status = status
    this.retryAfterMs = retryAfterMs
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

export async function readCloudResponse(response: Response, max: number, signal: AbortSignal, requireLength = false) {
  const declared = response.headers.get('Content-Length')
  if ((requireLength && declared === null)
    || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max))) {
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

export type CloudAccess = {
  token: string
  expiresAt: number
  account: string
  signal: AbortSignal
}

export type CloudConsent = { consentId: string; expiresAt: number }
export type CloudBalance = { available: number; reserved: number }
export type CloudSubmit = { consentId: string; audioWav: Uint8Array; text: string; refText: string }
export type CloudRecoveryResult =
  | { state: 'none' | 'submission_unconfirmed' }
  | { state: 'job'; job: CloudJob }

type ProductionOptions = {
  contract: 'v1.5'
  enabled: boolean
  consentVersion: string
  session: () => Promise<CloudAccess | null>
  refresh: (previous: CloudAccess) => Promise<CloudAccess>
  invalidate: (rejected: CloudAccess) => void
  request: (request: CloudRequest) => Promise<Response>
  recovery: CloudRecovery
}

const contractErrors = new Map<number, string[]>([
  [400, ['invalid_json', 'invalid_body', 'invalid_audio']],
  [401, ['unauthenticated', 'token_expired']],
  [402, ['insufficient_credits']],
  [403, ['cloud_access_denied', 'consent_required', 'consent_revoked']],
  [404, ['not_found', 'job_not_found']],
  [409, ['idempotency_conflict']],
  [410, ['output_unavailable']],
  [413, ['body_too_large']],
  [429, ['rate_limited']],
  [503, ['cloud_unavailable', 'capacity_unavailable', 'storage_unavailable']],
])

function retryAfter(response: Response) {
  const value = response.headers.get('Retry-After')
  if (!value || !/^\d+$/.test(value)) return undefined
  const ms = Number(value) * 1000
  return Number.isSafeInteger(ms) ? Math.min(ms, 2_147_000_000) : undefined
}

function object(value: unknown): Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'invalid_response')
  return value as Record<string, unknown>
}

function timestamp(value: unknown) {
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'invalid_response')
  return value
}

export function isCloudJobActive(job: CloudJob) {
  return job.status === 'queued' || job.status === 'starting' || job.status === 'running'
}

function contractJob(value: unknown, wait?: number, expectedId?: string): CloudJob {
  const payload = object(value)
  const { status } = payload
  requireValue(status === 'queued' || status === 'starting' || status === 'running' || status === 'succeeded'
    || status === 'failed' || status === 'cancelled' || status === 'expired', 'invalid_response')
  const id = identifier(payload.id)
  requireValue(!expectedId || expectedId === id, 'invalid_response')
  const job: CloudJob = { id, status, createdAt: timestamp(payload.createdAt), updatedAt: timestamp(payload.updatedAt),
    reservedCredits: creditCount(payload.reservedCredits), chargedCredits: creditCount(payload.chargedCredits) }
  if (payload.outputExpiresAt != null) job.outputExpiresAt = timestamp(payload.outputExpiresAt)
  if (typeof payload.error === 'string' && [...contractErrors.values()].some(codes => codes.includes(payload.error as string))) {
    job.error = payload.error
  }
  if (isCloudJobActive(job)) job.retryAfterMs = Math.max(250, wait ?? 1000)
  return job
}

function sha256(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

function createProductionClient(options: ProductionOptions) {
  // Serialize job operations and account-data deletion with journal updates.
  let tail = Promise.resolve<unknown>(undefined)
  function serialize<T>(operation: () => Promise<T>) {
    const pending = tail.then(operation)
    tail = pending.catch(() => {})
    return pending
  }

  async function journal<T>(operation: () => Promise<T>) {
    try { return await operation() } catch { throw new CloudDesktopError('recovery_unavailable') }
  }

  async function session() {
    requireValue(options.enabled, 'cloud_unavailable')
    const access = await options.session()
    requireValue(access && /^[\x21-\x7e]{1,4096}$/.test(access.token)
      && access.expiresAt > Date.now() && !access.signal.aborted, 'unauthenticated')
    return access
  }

  function check(access: CloudAccess) {
    requireValue(!access.signal.aborted, 'unauthenticated')
  }

  async function request(access: CloudAccess, method: CloudRequest['method'], path: string,
    optionsForRequest: { body?: string | Uint8Array; audio?: boolean; status?: number } = {}) {
    const { body, audio, status = 200 } = optionsForRequest
    const execute = (using: CloudAccess) => bounded(async timeout => {
      check(using)
      const signal = AbortSignal.any([timeout, using.signal])
      const response = await options.request({ path, method, body, signal, headers: {
        authorization: 'Bearer ' + using.token,
        ...(body !== undefined && { 'Content-Type': typeof body === 'string' ? 'application/json' : 'audio/wav' }),
      } })
      const success = response.status === status
      const wav = success && audio === true
      const wait = retryAfter(response)
      if (response.status < 200 || (response.status >= 300 && response.status < 400)
        || response.headers.get('Content-Type') !== (wav ? 'audio/wav' : 'application/json')
        || response.headers.get('Cache-Control') !== 'no-store'
        || response.headers.get('X-Content-Type-Options') !== 'nosniff') {
        void response.body?.cancel().catch(() => {})
        throw new CloudDesktopError('invalid_response', response.status)
      }
      const bytes = await readCloudResponse(response, wav ? 12 * 1024 * 1024 : 4096, signal, wav).catch(error => {
        throw new CloudDesktopError(error instanceof CloudDesktopError ? error.code : 'invalid_response', response.status)
      })
      check(using)
      if (wav) return { payload: wavBytes(bytes, false) as unknown, wait }
      let payload: unknown
      try { payload = JSON.parse(bytes.toString('utf8')) } catch { throw new CloudDesktopError('invalid_response', response.status) }
      if (!success) {
        const code = payload && typeof payload === 'object' && 'error' in payload ? payload.error : undefined
        if (response.status === 401 && code === 'unauthenticated') options.invalidate(using)
        throw new CloudDesktopError(typeof code === 'string' && contractErrors.get(response.status)?.includes(code)
          ? code : 'cloud_request_rejected', response.status, response.status === 429 ? wait : undefined)
      }
      return { payload, wait }
    }, 15_000)

    try {
      return await execute(access)
    } catch (error) {
      check(access)
      if (!(error instanceof CloudDesktopError && error.status === 401 && error.code === 'token_expired')) throw error
      const refreshed = await options.refresh(access).catch(error => {
        if (error instanceof CloudDesktopError && error.code === 'unauthenticated') {
          throw new CloudDesktopError(error.code, 401)
        }
        throw error
      })
      check(access)
      requireValue(refreshed.account === access.account && refreshed.signal === access.signal
        && refreshed.expiresAt > Date.now() && /^[\x21-\x7e]{1,4096}$/.test(refreshed.token), 'unauthenticated')
      return execute(refreshed)
    }
  }

  const references = '/cloud-ai/references'
  const jobs = '/cloud-ai/jobs'
  const consents = '/cloud-ai/consents'
  const jobPath = (id: string) => jobs + '/' + identifier(id)
  const isMissingJob = (error: unknown) => error instanceof CloudDesktopError
    && error.status === 404 && (error.code === 'job_not_found' || error.code === 'not_found')
  const isAuthLoss = (error: unknown) => error instanceof CloudDesktopError
    && (error.code === 'unauthenticated' || error.code === 'token_expired')

  async function getJob(access: CloudAccess, method: CloudRequest['method'], path: string, id?: string, body?: string) {
    const result = await request(access, method, path, { body })
    return contractJob(result.payload, result.wait, id)
  }

  async function release(access: CloudAccess, id: string) {
    await request(access, 'DELETE', references + '/' + id).catch(() => {})
  }

  async function record(access: CloudAccess, entry: RecoveryEntry, job: CloudJob) {
    check(access)
    if (!isCloudJobActive(job) && job.status !== 'succeeded') {
      await journal(() => options.recovery.clear(access.account))
    } else if (entry.jobId !== job.id || (entry.cancelPending && !isCloudJobActive(job))) {
      // Once the ID is known, discard the prompt and retain only the recovery identifiers.
      await journal(() => options.recovery.write(access.account, {
        jobId: job.id, ...((isCloudJobActive(job) && entry.cancelPending) && { cancelPending: true }),
      }))
    }
    check(access)
    return job
  }

  async function lookup(access: CloudAccess, key: string) {
    return getJob(access, 'GET', jobs + '?idempotencyKey=' + identifier(key)).catch(error => {
      if (error instanceof CloudDesktopError && error.status === 429) {
        throw new CloudDesktopError('submission_unconfirmed', 429, error.retryAfterMs ?? 1000)
      }
      if (!isMissingJob(error)) throw error
      return null
    })
  }

  async function reconcileJob(access: CloudAccess, id: string, entry?: RecoveryEntry) {
    const pending = entry?.cancelPending ? entry : undefined
    const delay = (pending?.cancelRetryAt ?? 0) - Date.now()
    if (delay > 0) throw new CloudDesktopError('rate_limited', 429, delay)
    const deferCancel = (wait: number) => journal(() => options.recovery.write(access.account, {
      ...pending, cancelRetryAt: Date.now() + Math.max(250, wait),
    }))
    const job = await getJob(access, pending ? 'DELETE' : 'GET', jobPath(id), id).catch(async error => {
      if (isMissingJob(error)) {
        if (entry) await journal(() => options.recovery.clear(access.account))
        throw new CloudDesktopError('job_not_found', 404)
      }
      if (pending && error instanceof CloudDesktopError && error.status === 429) {
        await deferCancel(error.retryAfterMs ?? 1000)
      }
      throw error
    })
    if (pending && isCloudJobActive(job)) await deferCancel(job.retryAfterMs ?? 1000)
    return entry ? record(access, entry, job) : job
  }

  return {
    async balance(): Promise<CloudBalance> {
      const access = await session()
      const result = object((await request(access, 'GET', '/cloud-ai/balance')).payload)
      requireValue(typeof result.available === 'number' && Number.isSafeInteger(result.available), 'invalid_response')
      return { available: result.available, reserved: creditCount(result.reserved) }
    },
    async consent(): Promise<CloudConsent> {
      const access = await session()
      const body = JSON.stringify({ consentVersion: options.consentVersion, speakerAttestation: true })
      requireValue(options.consentVersion && Buffer.byteLength(body) <= 1024, 'invalid_request')
      const result = object((await request(access, 'POST', consents, { body })).payload)
      return { consentId: identifier(result.consentId), expiresAt: timestamp(result.expiresAt) }
    },
    async revokeConsent(id: string) {
      const access = await session()
      const result = object((await request(access, 'DELETE', consents + '/' + identifier(id))).payload)
      requireValue(result.revoked === true, 'invalid_response')
    },
    async submit(input: CloudSubmit, expectedSession?: AbortSignal) {
      const access = await session()
      requireValue(!expectedSession || access.signal === expectedSession, 'unauthenticated')
      const consentId = identifier(input.consentId)
      const audio = wavBytes(input.audioWav, true)
      const target = text(input.text, 500)
      const transcript = text(input.refText, MAX_REFERENCE_TEXT_CHARS)
      const idempotencyKey = randomUUID()
      const jobBody = (referenceId: string) => JSON.stringify({ idempotencyKey, referenceId, consentId, text: target, refText: transcript })
      requireValue(Buffer.byteLength(jobBody('')) <= 4096, 'body_too_large')
      return serialize(async () => {
        check(access)
        requireValue(!await journal(() => options.recovery.read(access.account)), 'cloud_recovery_required')
        let referenceId: string | undefined
        let uncertain = false
        try {
          const grantBody = JSON.stringify({ consentId, sha256: sha256(audio), requestDigest: sha256(JSON.stringify([target, transcript])) })
          const grant = object((await request(access, 'POST', references, { body: grantBody })).payload)
          referenceId = identifier(grant.referenceId)
          const body = jobBody(referenceId)
          requireValue(Buffer.byteLength(body) <= 4096, 'body_too_large')
          const expiresAt = timestamp(grant.uploadExpiresAt)
          requireValue(expiresAt > Date.now(), 'reference_expired')
          const staged = object((await request(access, 'POST', references + '/' + referenceId, { body: audio })).payload)
          requireValue(staged.staged === true, 'invalid_response')
          requireValue(expiresAt > Date.now(), 'reference_expired')
          const entry: RecoveryEntry = { body, uploadExpiresAt: expiresAt }
          check(access)
          await journal(() => options.recovery.write(access.account, entry))
          uncertain = true
          let job: CloudJob
          try {
            job = await getJob(access, 'POST', jobs, undefined, body)
          } catch (error) {
            if (isAuthLoss(error)) throw error
            if (error instanceof CloudDesktopError && error.status && contractErrors.get(error.status)?.includes(error.code)
              && error.status >= 400 && error.status < 500) {
              await journal(() => options.recovery.clear(access.account))
              uncertain = false
              throw error
            }
            // A lost admission reply can represent a committed charge. Recover by the original key.
            const found = await lookup(access, idempotencyKey).catch(error => {
              if (isAuthLoss(error) || (error instanceof CloudDesktopError && error.code === 'submission_unconfirmed')) throw error
              return null
            })
            if (!found) throw new CloudDesktopError('submission_unconfirmed')
            job = found
          }
          return await record(access, entry, job)
        } finally {
          if (referenceId && !uncertain && !access.signal.aborted) await release(access, referenceId)
        }
      })
    },
    async recover(retry = false): Promise<CloudRecoveryResult> {
      const access = await session()
      return serialize(async () => {
        check(access)
        const entry = await journal(() => options.recovery.read(access.account))
        if (!entry) return { state: 'none' }
        if (entry.jobId) {
          const job = await reconcileJob(access, entry.jobId, entry).catch(error => {
            if (!isMissingJob(error)) throw error
            return null
          })
          return job ? { state: 'job', job } : { state: 'none' }
        }
        requireValue(entry.body, 'recovery_unavailable')
        const { idempotencyKey, referenceId } = JSON.parse(entry.body) as { idempotencyKey: string; referenceId: string }
        const job = await lookup(access, idempotencyKey)
        if (job) return { state: 'job', job: await record(access, entry, job) }
        if (entry.uploadExpiresAt !== undefined && entry.uploadExpiresAt <= Date.now()) {
          await journal(() => options.recovery.clear(access.account))
          return { state: 'none' }
        }
        if (!retry) return { state: 'submission_unconfirmed' }
        let retried: CloudJob
        try {
          retried = await getJob(access, 'POST', jobs, undefined, entry.body)
        } catch (error) {
          if (error instanceof CloudDesktopError && error.status && contractErrors.get(error.status)?.includes(error.code)
            && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429) {
            await journal(() => options.recovery.clear(access.account))
            if (!access.signal.aborted) await release(access, referenceId)
          }
          throw error
        }
        return { state: 'job', job: await record(access, entry, retried) }
      })
    },
    async status(id: string) {
      const access = await session()
      return serialize(async () => {
        check(access)
        const entry = await journal(() => options.recovery.read(access.account))
        return reconcileJob(access, id, entry?.jobId === id ? entry : undefined)
      })
    },
    async cancel(id: string) {
      const access = await session()
      return serialize(async () => {
        check(access)
        const entry = await journal(() => options.recovery.read(access.account))
        requireValue(entry?.jobId === id, 'cloud_recovery_required')
        const pending = entry.cancelPending ? entry : { ...entry, cancelPending: true as const }
        if (!entry.cancelPending) await journal(() => options.recovery.write(access.account, pending))
        return reconcileJob(access, id, pending)
      })
    },
    async audio(id: string) {
      const access = await session()
      return serialize(async () => {
        check(access)
        const entry = await journal(() => options.recovery.read(access.account))
        requireValue(entry?.jobId === id, 'job_not_found')
        const result = await request(access, 'GET', jobPath(id) + '/audio', { audio: true })
        check(access)
        return new Uint8Array(result.payload as Uint8Array)
      })
    },
    async forgetCompleted(id: string) {
      const access = await session()
      return serialize(async () => {
        check(access)
        const entry = await journal(() => options.recovery.read(access.account))
        requireValue(entry?.jobId === id, 'cloud_recovery_required')
        const job = await getJob(access, 'GET', jobPath(id), id).catch(error => {
          if (!isMissingJob(error)) throw error
          return null
        })
        requireValue(!job || !isCloudJobActive(job), 'cloud_job_active')
        await journal(() => options.recovery.clear(access.account))
        check(access)
      })
    },
    async deleteAccountData() {
      const access = await session()
      return serialize(async () => {
        const result = object((await request(access, 'DELETE', '/cloud-ai/account/data', { status: 202 })).payload)
        requireValue(result.state === 'requested' || result.state === 'completed', 'invalid_response')
        requireValue(Array.isArray(result.retained) && result.retained.every(value =>
          value === 'ledger' || value === 'purchase' || value === 'consent'), 'invalid_response')
        const requestId = identifier(result.requestId)
        await journal(() => options.recovery.clear(access.account))
        check(access)
        return { requestId, state: result.state, retained: result.retained as string[] }
      })
    },
  }
}

export type ProductionCloudAiClient = ReturnType<typeof createProductionClient>
export function createCloudAiClient(options: ProductionOptions): ProductionCloudAiClient
export function createCloudAiClient(options: Options): ReturnType<typeof createPreviewClient>
export function createCloudAiClient(options: ProductionOptions | Options) {
  return 'contract' in options ? createProductionClient(options) : createPreviewClient(options)
}

/** Privileged request boundary. It has no URL, fetch implementation or IPC registration. */
function createPreviewClient(options: Options) {
  let submitting = false
  let submissionUnconfirmed = false

  function currentSession() {
    requireValue(options.enabled === true, 'cloud_unavailable')
    const session = options.session()
    requireValue(session && typeof session.token === 'string'
      && /^[\x21-\x7e]{1,4096}$/.test(session.token) && Number.isFinite(session.expiresAt)
      && session.expiresAt > Date.now(), 'unauthenticated')
    if (options.recovery) identifier(session.account)
    return { ...session }
  }

  function stillAuthorized(session: CloudSession) {
    const current = currentSession()
    requireValue(current.token === session.token && current.account === session.account, 'unauthenticated')
  }

  async function send(session: CloudSession, method: CloudRequest['method'], path: string, body?: string, audio = false) {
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
      const bytes = await readCloudResponse(response, audio ? 12 * 1024 * 1024 : 4096, signal)
      return audio ? wavBytes(bytes, false) : JSON.parse(bytes.toString('utf8')) as unknown
    })
  }

  const jobPath = (id: string) => `/cloud-ai/jobs/${identifier(id)}`
  const terminal = (job: CloudJob) => !['queued', 'running'].includes(job.status)

  async function journal<T>(operation: (store: CloudRecovery) => Promise<T>) {
    requireValue(options.recovery, 'recovery_unavailable')
    try {
      return await operation(options.recovery)
    } catch {
      throw new CloudDesktopError('recovery_unavailable')
    }
  }

  async function recordJob(session: CloudSession, entry: RecoveryEntry, job: CloudJob) {
    if (terminal(job) && job.status !== 'succeeded') {
      await journal(store => store.clear(session.account!))
    } else if (entry.jobId !== job.id || (entry.cancelPending && terminal(job))) {
      await journal(store => store.write(session.account!, { body: entry.body, jobId: job.id,
        ...(!terminal(job) && entry.cancelPending && { cancelPending: true }) }))
    }
    return job
  }

  // Serialize submit/recovery/cancellation and journal updates in the main process.
  async function exclusive<T>(operation: () => Promise<T>) {
    requireValue(!submitting, 'submission_in_progress')
    submitting = true
    try { return await operation() } finally { submitting = false }
  }

  return {
    async balance() {
      const session = currentSession()
      const payload = await send(session, 'GET', '/cloud-ai/balance') as { available?: unknown; reserved?: unknown }
      stillAuthorized(session)
      return { available: creditCount(payload?.available), reserved: creditCount(payload?.reserved) }
    },
    async submit(input: { consent: boolean; audioWav: Uint8Array; text: string; refText: string }) {
      const session = currentSession()
      requireValue(input?.consent === true, 'cloud_consent_required')
      const audio = wavBytes(input.audioWav, true)
      const target = text(input.text, 500)
      const transcript = text(input.refText, MAX_REFERENCE_TEXT_CHARS)
      const digest = createHash('sha256').update(audio).digest('hex')
      return exclusive(async () => {
        requireValue(!submissionUnconfirmed, 'submission_unconfirmed')
        if (options.recovery) {
          requireValue(!await journal(store => store.read(session.account!)), 'cloud_recovery_required')
        }
        let grant: ReferenceGrant | undefined
        let admissionAttempted = false
        try {
          stillAuthorized(session)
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
          stillAuthorized(session)
          requireValue(approved.expiresAt > Date.now(), 'verified_permission_required')
          await bounded(signal => options.stageReference(session, approved, audio, signal))
          stillAuthorized(session)
          requireValue(approved.expiresAt > Date.now(), 'verified_permission_required')
          const entry = { body }
          if (options.recovery) {
            await journal(store => store.write(session.account!, entry))
          }
          admissionAttempted = true
          let job: CloudJob
          try {
            stillAuthorized(session)
            job = jobView(await send(session, 'POST', '/cloud-ai/jobs', body))
          } catch (error) {
          if (error instanceof CloudDesktopError && error.status && error.status >= 400
            && error.status < 500 && error.status !== 408) {
              // The backend rejected admission. Release only if the reference is still unclaimed.
              if (options.recovery) await journal(store => store.clear(session.account!))
              admissionAttempted = false
              throw error
            }
            try {
              stillAuthorized(session)
              job = jobView(await send(session, 'POST', '/cloud-ai/jobs', body))
            } catch {
              // A request may have committed. Never delete its reference or invent a fresh key.
              if (!options.recovery) submissionUnconfirmed = true
              throw new CloudDesktopError('submission_unconfirmed')
            }
          }
          if (options.recovery) await recordJob(session, entry, job)
          stillAuthorized(session)
          return job
        } finally {
          if (grant && !admissionAttempted) {
            const unused = grant
            await bounded(signal => options.releaseUnclaimed(session, unused, signal)).catch(() => {})
          }
        }
      })
    },
    async recover(retryUncertain = false) {
      const session = currentSession()
      return exclusive(async () => {
        const entry = await journal(store => store.read(session.account!))
        stillAuthorized(session)
        if (!entry) return { state: 'none' as const }
        if (!entry.jobId && !retryUncertain) return { state: 'submission_unconfirmed' as const }
        if (entry.jobId && retryUncertain) throw new CloudDesktopError('invalid_request')
        const job = entry.jobId
          ? jobView(await send(session, entry.cancelPending ? 'DELETE' : 'GET', jobPath(entry.jobId)), entry.jobId)
          : jobView(await send(session, 'POST', '/cloud-ai/jobs', entry.body))
        await recordJob(session, entry, job)
        stillAuthorized(session)
        return { state: 'job' as const, job }
      })
    },
    async status(id: string) {
      const session = currentSession()
      const job = jobView(await send(session, 'GET', jobPath(id)), id)
      stillAuthorized(session)
      return job
    },
    async cancel(id: string) {
      const session = currentSession()
      const path = jobPath(id)
      return exclusive(async () => {
        const entry = options.recovery ? await journal(store => store.read(session.account!)) : null
        if (options.recovery) {
          requireValue(entry?.jobId === id, 'cloud_recovery_required')
          await journal(store => store.write(session.account!, { ...entry, cancelPending: true }))
        }
        stillAuthorized(session)
        const job = jobView(await send(session, 'DELETE', path), id)
        if (entry) await recordJob(session, { ...entry, cancelPending: true }, job)
        stillAuthorized(session)
        return job
      })
    },
    async audio(id: string) {
      const session = currentSession()
      const bytes = await send(session, 'GET', jobPath(id) + '/audio', undefined, true) as Uint8Array
      stillAuthorized(session)
      return bytes
    },
    async forgetCompleted(id: string) {
      const session = currentSession()
      const path = jobPath(id)
      return exclusive(async () => {
        const entry = await journal(store => store.read(session.account!))
        requireValue(entry?.jobId === id, 'cloud_recovery_required')
        stillAuthorized(session)
        const job = jobView(await send(session, 'GET', path), id)
        requireValue(terminal(job), 'cloud_job_active')
        stillAuthorized(session)
        await journal(store => store.clear(session.account!))
      })
    },
  }
}
