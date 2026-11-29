import { createRoot } from 'react-dom/client'
import { useEffect, useRef, useState } from 'react'
import { CloudAiPreviewPanel, type CloudAiPreview } from '../../src/components/clips/CloudAiPreviewPanel'
import type { cloudAiBridge } from '../../electron/cloudAiBridge'
import type { CloudJobStatus } from '../../electron/cloudAiClient'

declare const STEP6_REFERENCE: string
const bridge = (window as unknown as { cloudAi: ReturnType<typeof cloudAiBridge> }).cloudAi
type Job = { id: string; status: CloudJobStatus; error?: string }
type Recovery = { state: 'none' | 'submission_unconfirmed' } | { state: 'job'; job: Job }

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

function Step6Preview() {
  const [recovery, setRecovery] = useState<Recovery>()
  const [unconfirmed, setUnconfirmed] = useState(false)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState('')
  const [panel, setPanel] = useState(0)
  const adapter = useRef<CloudAiPreview>({
    ...client,
    async submit() {
      try { return await client.submit() }
      catch (error) {
        if (error instanceof Error && error.message === 'submission_unconfirmed') setUnconfirmed(true)
        throw error
      }
    },
    async status(id) {
      const job = await value<Job>(bridge.status(id))
      if (job.status === 'failed' && job.error) setError('Cloud AI stopped (' + job.error + ').')
      return job.status
    },
  })
  useEffect(() => {
    void value<Recovery>(bridge.recover()).then(result => {
      setRecovery(result)
      setUnconfirmed(result.state === 'submission_unconfirmed')
    }).catch(() => setUnconfirmed(true))
  }, [])

  async function retryUnconfirmed() {
    setChecking(true)
    try {
      const result = await value<Recovery>(bridge.retryUnconfirmed())
      setRecovery(result)
      setUnconfirmed(result.state === 'submission_unconfirmed')
      if (result.state !== 'submission_unconfirmed') {
        setError('')
        setPanel(previous => previous + 1)
      }
    } catch {
      setError('Cloud AI recovery could not be confirmed.')
    } finally { setChecking(false) }
  }

  return <>
    {recovery && recovery.state !== 'submission_unconfirmed' && <CloudAiPreviewPanel key={panel} active
      client={adapter.current} onBusyChange={() => {}}
      recoveredJobId={recovery.state === 'job' ? recovery.job.id : undefined} />}
    {unconfirmed && <button type="button" disabled={checking} onClick={() => void retryUnconfirmed()}>
      Check unconfirmed submission
    </button>}
    {error && <p role="alert">{error}</p>}
  </>
}

createRoot(document.getElementById('root')!).render(<Step6Preview />)
