import { CloudDesktopError, type createCloudAiClient, type CloudAccess, type ProductionCloudAiClient } from './cloudAiClient.ts'
import type { CloudSessionView } from './cloudAiBridge.ts'
import { MAX_WAV_BYTES, MAX_REFERENCE_TEXT_CHARS } from '../shared/aiReference.ts'

type Client = ReturnType<typeof createCloudAiClient>
type Frame = { url: string }
type Sender = { mainFrame: Frame }
type Event = { sender: Sender; senderFrame: Frame | null }
type Handle = (channel: string, callback: (event: Event, ...args: unknown[]) => Promise<unknown>) => void

function documentUrl(value: string) {
  const url = new URL(value)
  url.hash = ''
  return url.href
}

function registerHandlers(handle: Handle, info: { expectedDocument: string; getSender: () => Sender | null },
  operations: Record<string, (args: unknown[]) => Promise<unknown>>, production = false) {
  const expected = documentUrl(info.expectedDocument)
  for (const [channel, operation] of Object.entries(operations)) {
    handle(channel, async (event, ...args) => {
      const frame = event.senderFrame
      const trusted = () => {
        try {
          return event.sender === info.getSender()
            && frame !== null && frame === event.senderFrame && frame === event.sender.mainFrame
            && documentUrl(frame.url) === expected
        } catch { return false }
      }
      try {
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        const value = await operation(args)
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        return { ok: true, value: production ? value ?? null : value }
      } catch (error) {
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        if (!(error instanceof CloudDesktopError)) return { ok: false, error: 'cloud_unavailable' }
        return { ok: false, error: error.code,
          ...(production && error.status !== undefined && { status: error.status }),
          ...(production && error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
        }
      }
    })
  }
}

/** Install only in a separately reviewed main-process entry with a trusted document. */
export function registerCloudAiIpc(handle: Handle, options: {
  enabled?: boolean
  expectedDocument: string
  getSender: () => Sender | null
  client: Client
}) {
  if (options.enabled !== true) return
  const document = new URL(options.expectedDocument)
  if (!['file:', 'https:', 'http:'].includes(document.protocol)
    || document.username || document.password) throw new CloudDesktopError('invalid_document')
  const client = options.client
  const id = (args: unknown[]) => {
    const [value] = args
    if (args.length !== 1 || typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) {
      throw new CloudDesktopError('invalid_request')
    }
    return value
  }
  const operations = {
    'cloud-ai:balance': (args: unknown[]) => {
      if (args.length) throw new CloudDesktopError('invalid_request')
      return client.balance()
    },
    'cloud-ai:request-capacity': (args: unknown[]) => {
      if (args.length) throw new CloudDesktopError('invalid_request')
      return client.capacity(true)
    },
    'cloud-ai:capacity-status': (args: unknown[]) => {
      if (args.length) throw new CloudDesktopError('invalid_request')
      return client.capacity()
    },
    'cloud-ai:submit': (args: unknown[]) => {
      const value = args[0] as Partial<Parameters<Client['submit']>[0]> | null
      if (args.length !== 1 || !value || typeof value !== 'object'
        || Object.keys(value).some(key => !['consent', 'audioWav', 'text', 'refText'].includes(key))
        || value.consent !== true || !(value.audioWav instanceof Uint8Array)
        || value.audioWav.byteLength > MAX_WAV_BYTES
        || typeof value.text !== 'string' || value.text.length > 500
        || typeof value.refText !== 'string' || value.refText.length > MAX_REFERENCE_TEXT_CHARS) {
        throw new CloudDesktopError('invalid_request')
      }
      return client.submit({ consent: true, audioWav: value.audioWav, text: value.text, refText: value.refText })
    },
    'cloud-ai:recover': (args: unknown[]) => {
      if (args.length) throw new CloudDesktopError('invalid_request')
      return client.recover()
    },
    'cloud-ai:retry-unconfirmed': (args: unknown[]) => {
      if (args.length) throw new CloudDesktopError('invalid_request')
      return client.recover(true)
    },
    'cloud-ai:status': (args: unknown[]) => client.status(id(args)),
    'cloud-ai:cancel': (args: unknown[]) => client.cancel(id(args)),
    'cloud-ai:audio': (args: unknown[]) => client.audio(id(args)),
    'cloud-ai:forget-completed': (args: unknown[]) => client.forgetCompleted(id(args)),
  }

  registerHandlers(handle, options, operations)
}

function invalid(): never { throw new CloudDesktopError('invalid_request') }
function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value)) return invalid()
  return value
}

type Reference = { name: string; bytes: Uint8Array }

export function registerProductionCloudAiIpc(handle: Handle, options: {
  expectedDocument: string
  getSender: () => Sender | null
  client: ProductionCloudAiClient
  session: () => Promise<CloudAccess | null>
  signIn: () => Promise<void>
  cancelSignIn: () => void
  resetSavedSignIn: () => Promise<void>
  signOut: () => Promise<void>
  consentText: string
  consentVersion: string
  pickReference: () => Promise<Reference | null>
}) {
  const client = options.client
  let reference: (Reference & { signal: AbortSignal; sender: Sender }) | undefined
  let picking = false

  function command(args: unknown[]) {
    const [arg] = args
    if (args.length !== 1 || !arg || typeof arg !== 'object' || Array.isArray(arg)) return invalid()
    return arg as Record<string, unknown>
  }
  function noArgs(args: unknown[]) {
    if (args.length) invalid()
  }
  function oneId(args: unknown[]) {
    if (args.length !== 1) return invalid()
    return identifier(args[0])
  }
  async function current() {
    const access = await options.session()
    if (!access || access.signal.aborted) throw new CloudDesktopError('unauthenticated')
    return access
  }

  registerHandlers(handle, options, {
    'cloud-ai:sign-in': async args => {
      if (!args.length) return options.signIn()
      const input = command(args)
      if (Object.keys(input).length !== 1) return invalid()
      if (input.action === 'cancel') return options.cancelSignIn()
      if (input.action === 'resetSavedSignIn') return options.resetSavedSignIn()
      return invalid()
    },
    'cloud-ai:sign-out': async args => {
      noArgs(args)
      reference = undefined
      await options.signOut()
    },
    'cloud-ai:status': async args => {
      const input = command(args)
      switch (input.action) {
        case 'session': {
          if (Object.keys(input).length !== 1) return invalid()
          const session = await options.session()
          return { signedIn: !!session && !session.signal.aborted, consentText: options.consentText,
            consentVersion: options.consentVersion } satisfies CloudSessionView
        }
        case 'recover':
        case 'retry':
          if (Object.keys(input).length !== 1) return invalid()
          return client.recover(input.action === 'retry')
        case 'job':
        case 'forget':
          if (Object.keys(input).length !== 2) return invalid()
          return input.action === 'job' ? client.status(identifier(input.id)) : client.forgetCompleted(identifier(input.id))
        default: return invalid()
      }
    },
    'cloud-ai:balance': async args => {
      noArgs(args)
      return client.balance()
    },
    'cloud-ai:consent': async args => {
      const input = command(args)
      if (Object.keys(input).length !== 2) return invalid()
      if (input.action === 'record' && input.speakerAttestation === true) return client.consent()
      if (input.action === 'revoke') return client.revokeConsent(identifier(input.id))
      if (input.action === 'deleteData' && input.confirmed === true) {
        reference = undefined
        return client.deleteAccountData()
      }
      return invalid()
    },
    'cloud-ai:submit': async args => {
      const input = command(args)
      const sender = options.getSender()
      if (!sender) return invalid()
      if (input.action === 'pickReference' && Object.keys(input).length === 1) {
        if (picking) throw new CloudDesktopError('selection_in_progress')
        const access = await current()
        if (picking) throw new CloudDesktopError('selection_in_progress')
        picking = true
        try {
          const selected = await options.pickReference()
          if (access.signal.aborted || sender !== options.getSender()) throw new CloudDesktopError('unauthenticated')
          if (!selected) return null
          reference = { ...selected, signal: access.signal, sender }
          return { name: selected.name }
        } finally {
          picking = false
        }
      }
      if (input.action !== 'generate' || Object.keys(input).length !== 4 || typeof input.text !== 'string'
        || input.text.length > 500 || typeof input.refText !== 'string' || input.refText.length > MAX_REFERENCE_TEXT_CHARS) return invalid()
      const consentId = identifier(input.consentId)
      const access = await current()
      const selected = reference
      if (!selected || selected.signal !== access.signal || selected.sender !== sender || sender !== options.getSender()) {
        throw new CloudDesktopError('reference_required')
      }
      reference = undefined
      return client.submit({ consentId, audioWav: selected.bytes, text: input.text, refText: input.refText }, access.signal)
    },
    'cloud-ai:cancel': async args => client.cancel(oneId(args)),
    'cloud-ai:audio': async args => client.audio(oneId(args)),
  }, true)
  return { clearReference: () => { reference = undefined } }
}
