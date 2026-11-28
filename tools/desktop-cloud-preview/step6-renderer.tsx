import { createRoot } from 'react-dom/client'
import { CloudAiPreviewPanel, type CloudAiPreview } from '../../src/components/clips/CloudAiPreviewPanel'
import type { cloudAiBridge } from '../../electron/cloudAiBridge'
import type { CloudJobStatus } from '../../electron/cloudAiClient'

declare const STEP6_REFERENCE: string
const bridge = (window as unknown as { cloudAi: ReturnType<typeof cloudAiBridge> }).cloudAi
type Job = { id: string; status: CloudJobStatus }

async function value<T>(reply: Promise<unknown>): Promise<T> {
  const result = await reply as { ok: true; value: T } | { ok: false; error: string }
  if (result.ok !== true) throw Error(result.error)
  return result.value
}

const client: CloudAiPreview = {
  operatorSessionExpiresAt: Number(location.hash.slice(1)),
  capacity: () => value(bridge.capacityStatus()),
  balance: async () => (await value<{ available: number }>(bridge.balance())).available,
  submit: async () => (await value<Job>(bridge.submit({
    consent: true,
    audioWav: Uint8Array.from(atob(STEP6_REFERENCE), char => char.charCodeAt(0)),
    text: 'The lantern is ready.',
    refText: 'The little paper boat sailed across the quiet pond.',
  }))).id,
  status: async id => (await value<Job>(bridge.status(id))).status,
  cancel: async id => (await value<Job>(bridge.cancel(id))).status,
  audio: async id => new Blob([await value<ArrayBuffer>(bridge.audio(id))], { type: 'audio/wav' }),
}

const root = createRoot(document.getElementById('root')!)
void value<{ state: 'none' | 'submission_unconfirmed' } | { state: 'job'; job: Job }>(bridge.recover())
  .then(recovery => {
    if (recovery.state === 'submission_unconfirmed') throw Error('Unconfirmed job')
    root.render(<CloudAiPreviewPanel active client={client} onBusyChange={() => {}}
      recoveredJobId={recovery.state === 'job' ? recovery.job.id : undefined} />)
  })
  .catch(() => root.render(<p role="alert">Cloud AI recovery could not be confirmed.</p>))
