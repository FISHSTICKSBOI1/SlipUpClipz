import { ipcMain, type BrowserWindow } from 'electron'
import { MAX_REFERENCE_TEXT_CHARS, MAX_WAV_BYTES } from '../shared/aiReference.js'
import { requiresProLicense } from '../shared/appTypes.js'
import { STORE_LOCAL_AI_MESSAGE } from '../shared/storeEdition.js'
import { isMicrosoftStorePackage } from '../shared/updateChannel.js'
import { AI_GENERATION_STOPPED, PORT_IN_USE_MESSAGE, removeOwnedSessionTemps, type AiWorkerController, type WorkerSession } from './aiWorkerControl.js'
import { getAiOutputDirectory, getAiWorker } from './aiWorker.js'
import { isProLicense } from './license.js'
import { getLicense } from './store.js'

const MAX_RETURN_BYTES = 12 * 1024 * 1024

type GenerateInput = {
  audioWav: Uint8Array
  refText: string
  text: string
  temporary?: boolean
  sessionId?: string
  consent?: boolean
  requestId?: string
}

type TranscribeInput = {
  audioWav: Uint8Array
  consent?: boolean
}

export type TranscribeResult = {
  text: string
  noSpeech: boolean
  unclear: boolean
  truncated: boolean
}

function assertWavPayload(audioWav: unknown): Uint8Array {
  if (!(audioWav instanceof Uint8Array) || audioWav.length > MAX_WAV_BYTES || audioWav.length < 500) {
    throw new Error('Invalid reference audio.')
  }
  return audioWav
}

function wavFormData(audioWav: Uint8Array): FormData {
  const form = new FormData()
  const referenceBytes = new Uint8Array(audioWav.length)
  referenceBytes.set(audioWav)
  form.append('reference_audio', new Blob([referenceBytes.buffer as ArrayBuffer], { type: 'audio/wav' }), 'reference.wav')
  return form
}

async function readAiError(response: Response, fallback: string): Promise<string> {
  try {
    const error = await response.json() as { detail?: unknown }
    if (typeof error.detail === 'string') return error.detail
  } catch { /* keep fallback */ }
  return fallback
}

function generationRequestId(value: unknown): string {
  return typeof value === 'string' && /^gen-[\w.-]{1,80}$/.test(value) ? value : ''
}

function generationSessionId(value: unknown): string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value
    : ''
}

function publishGenerationStage(
  getMainWindow: () => BrowserWindow | null,
  requestId: string,
  stage: 'loading' | 'generating' | 'finishing',
): void {
  if (!requestId) return
  const window = getMainWindow()
  if (!window || window.isDestroyed()) return
  window.webContents.send('ai:generate-progress', { requestId, stage })
}

function worker(): AiWorkerController {
  return getAiWorker()
}

const activeGenerations = new Map<string, { abort: AbortController; activeWorker?: AiWorkerController }>()

async function postAi(
  session: WorkerSession,
  pathname: string,
  form: FormData,
  timeoutMs: number,
  cancel?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  try {
    return await fetch(`${session.url}${pathname}`, {
      method: 'POST',
      headers: {
        'X-SlipUpClipz-Client': 'electron',
        'X-SlipUpClipz-Worker': session.token,
      },
      body: form,
      signal,
    })
  } catch (error) {
    if (cancel?.aborted) throw new Error(AI_GENERATION_STOPPED)
    const name = error instanceof Error ? error.name : ''
    const timedOut = name === 'TimeoutError' || name === 'AbortError'
    console.error(timedOut ? '[ai] connection failure: timed out' : '[ai] connection failure', error)
    if (timedOut) {
      throw new Error('AI Clone took too long to finish. Try again.')
    }
    throw new Error('The AI engine stopped before it finished. Try again.')
  }
}

function ensureSource(event: Electron.IpcMainInvokeEvent, getMainWindow: () => BrowserWindow | null) {
  if (event.sender.id !== getMainWindow()?.webContents.id) {
    throw new Error('Unexpected AI request source.')
  }
}

function ensureAiEntitlement(): void {
  if (requiresProLicense('aiVoice') && !isProLicense(getLicense())) {
    throw new Error('AI Voice Cloning is a Pro feature.')
  }
}

function storePackage(): boolean {
  return isMicrosoftStorePackage(process.windowsStore, process.execPath)
}

function refuseStoreAi(): { ready: false; message: string } {
  return { ready: false, message: STORE_LOCAL_AI_MESSAGE }
}

export function registerAiVoiceIpc(getMainWindow: () => BrowserWindow | null): void {
  ipcMain.handle('ai:health', async (event) => {
    ensureSource(event, getMainWindow)
    if (storePackage()) return refuseStoreAi()
    return worker().health()
  })

  ipcMain.handle('ai:restart', async (event) => {
    ensureSource(event, getMainWindow)
    if (storePackage()) return { ok: false as const, code: 'failed' as const, message: STORE_LOCAL_AI_MESSAGE }
    ensureAiEntitlement()
    return worker().restartOwnedEngine()
  })

  ipcMain.handle('ai:cancel', async (event, input: { requestId?: string; sessionId?: string }) => {
    ensureSource(event, getMainWindow)
    if (storePackage()) return { stopped: false, message: STORE_LOCAL_AI_MESSAGE }
    const requestId = generationRequestId(input?.requestId)
    const generation = activeGenerations.get(requestId)
    if (!generation) return { stopped: true }
    generation.abort.abort()
    const outcome = await generation.activeWorker?.cancelOwnedGeneration()
    if (outcome !== 'foreign') {
      const sessionId = generationSessionId(input?.sessionId)
      if (sessionId) removeOwnedSessionTemps(getAiOutputDirectory(), sessionId)
    }
    return outcome === 'foreign'
      ? { stopped: false, message: PORT_IN_USE_MESSAGE }
      : { stopped: true }
  })

  ipcMain.handle('ai:transcribe', async (event, input: TranscribeInput): Promise<TranscribeResult> => {
    ensureSource(event, getMainWindow)
    if (storePackage()) throw new Error(STORE_LOCAL_AI_MESSAGE)
    ensureAiEntitlement()
    const audioWav = assertWavPayload(input?.audioWav)
    const form = wavFormData(audioWav)

    const response = await worker().run(input?.consent === true, (session) => postAi(session, '/transcribe-from-clip', form, 60000))

    if (!response.ok) {
      throw new Error(await readAiError(response, `AI server returned HTTP ${response.status}.`))
    }

    const payload = await response.json().catch(() => null) as Partial<TranscribeResult> | null
    if (!payload || typeof payload.text !== 'string' || typeof payload.noSpeech !== 'boolean' || typeof payload.unclear !== 'boolean') {
      throw new Error('Transcription failed. Enter the words manually.')
    }
    return {
      text: payload.text,
      noSpeech: payload.noSpeech,
      unclear: payload.unclear,
      truncated: payload.truncated === true,
    }
  })

  ipcMain.handle('ai:generate', async (event, input: GenerateInput): Promise<Uint8Array> => {
    ensureSource(event, getMainWindow)
    if (storePackage()) throw new Error(STORE_LOCAL_AI_MESSAGE)
    ensureAiEntitlement()
    const audioWav = assertWavPayload(input?.audioWav)
    const text = input.text?.trim()
    const refText = input.refText?.trim()
    if (!text || text.length > 500 || !refText || refText.length > MAX_REFERENCE_TEXT_CHARS) {
      throw new Error('Please enter the reference transcript and up to 500 characters of speech.')
    }

    const form = wavFormData(audioWav)
    form.append('text', text)
    form.append('ref_text', refText)
    const sessionId = generationSessionId(input.sessionId)
    if (sessionId) form.append('session_id', sessionId)
    if (input.temporary !== false) form.append('temporary', '1')

    const requestId = generationRequestId(input?.requestId)
    const abort = new AbortController()
    const generation: { abort: AbortController; activeWorker?: AiWorkerController } = { abort }
    if (requestId && activeGenerations.has(requestId)) throw new Error('This generation is already running.')
    const currentWorker = worker()
    if (requestId) activeGenerations.set(requestId, generation)
    let response: Response
    try {
      response = await currentWorker.run(
        input?.consent === true,
        (session) => {
          if (abort.signal.aborted) throw new Error(AI_GENERATION_STOPPED)
          publishGenerationStage(getMainWindow, requestId, 'generating')
          return postAi(session, '/generate-from-clip', form, 180000, abort.signal)
        },
        {
          signal: abort.signal,
          onActive: () => { generation.activeWorker = currentWorker },
          onLoading: () => publishGenerationStage(getMainWindow, requestId, 'loading'),
        },
      )
    } finally {
      if (requestId) activeGenerations.delete(requestId)
    }

    if (abort.signal.aborted) throw new Error(AI_GENERATION_STOPPED)

    if (!response.ok) {
      throw new Error(await readAiError(response, `AI server returned HTTP ${response.status}.`))
    }

    publishGenerationStage(getMainWindow, requestId, 'finishing')

    if (Number(response.headers.get('content-length') ?? 0) > MAX_RETURN_BYTES) {
      throw new Error('Generated audio exceeds the size limit.')
    }
    const data = await response.arrayBuffer()
    if (!data.byteLength || data.byteLength > MAX_RETURN_BYTES) {
      throw new Error('Generated audio was empty or too large.')
    }
    return new Uint8Array(data)
  })
}
