import { CloudDesktopError, type createCloudAiClient } from './cloudAiClient.ts'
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
  const expected = documentUrl(document.href)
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

  for (const [channel, operation] of Object.entries(operations)) {
    handle(channel, async (event, ...args) => {
      const frame = event.senderFrame
      const trusted = () => {
        try {
          return event.sender === options.getSender()
            && frame !== null && frame === event.senderFrame && frame === event.sender.mainFrame
            && documentUrl(frame.url) === expected
        } catch { return false }
      }
      try {
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        const value = await operation(args)
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        return { ok: true, value }
      } catch (error) {
        if (!trusted()) return { ok: false, error: 'unauthorized_sender' }
        const code = error instanceof CloudDesktopError ? error.code : 'cloud_unavailable'
        return { ok: false, error: code }
      }
    })
  }
}
