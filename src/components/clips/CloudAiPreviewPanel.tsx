import { useEffect, useRef, useState } from 'react'
import type { CloudCapacity } from '../../../electron/cloudAiClient'

export type CloudAiPreview = {
  operatorSessionExpiresAt?: number
  capacity?: (start?: boolean) => Promise<CloudCapacity>
  balance: () => Promise<number>
  submit: () => Promise<string>
  status: (id: string) => Promise<'queued' | 'running' | 'succeeded' | 'cancelled' | 'failed'>
  audio: (id: string) => Promise<Blob>
  cancel: (id: string) => Promise<'queued' | 'running' | 'succeeded' | 'cancelled' | 'failed'>
}

type PreviewTake = { id: string; url: string }
type PreviewAttempt = { id?: string; cancelled: boolean; cancellation?: ReturnType<CloudAiPreview['cancel']> }
const capacityLabel: Record<CloudCapacity['phase'], string> = {
  disabled: 'Cloud AI is paused.',
  stopped: 'The shared worker is stopped.',
  starting: 'Starting the shared worker…',
  allocating: 'Waiting for a GPU…',
  downloading: 'Downloading the worker image…',
  initializing: 'Loading the voice model…',
  ready: 'The shared worker is ready.',
  interrupted: 'The worker was interrupted.',
  stopping: 'The shared worker is shutting down…',
}

export function CloudAiPreviewPanel({ client, active, onBusyChange, recoveredJobId }: {
  client: CloudAiPreview
  recoveredJobId?: string
  active: boolean
  onBusyChange: (busy: boolean) => void
}) {
  const [balance, setBalance] = useState<number | null>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [canCancel, setCanCancel] = useState(false)
  const [consent, setConsent] = useState(false)
  const [submissionUnconfirmed, setSubmissionUnconfirmed] = useState(false)
  const [takes, setTakes] = useState<PreviewTake[]>([])
  const [capacity, setCapacity] = useState<CloudCapacity | null>(null)
  const [watchCapacity, setWatchCapacity] = useState(false)
  const [starting, setStarting] = useState(false)
  const pending = useRef<PreviewAttempt | null>(null)
  const urls = useRef<string[]>([])
  const alive = useRef(true)
  const mountedClient = useRef(client)
  const resumed = useRef(false)
  const operatorManaged = client.operatorSessionExpiresAt !== undefined
  const capacityAllowsSubmit = !client.capacity || (operatorManaged
    ? !!capacity && ['allocating', 'downloading', 'initializing', 'ready'].includes(capacity.phase)
    : capacity?.phase === 'ready')
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    alive.current = true
    const ownedUrls = urls.current
    return () => {
      alive.current = false
      const attempt = pending.current
      if (attempt) {
        attempt.cancelled = true
        if (attempt.id && mountedClient.current.operatorSessionExpiresAt === undefined) {
          void mountedClient.current.cancel(attempt.id).catch(() => {})
        }
      }
      for (const url of ownedUrls) URL.revokeObjectURL(url)
      ownedUrls.length = 0
    }
  }, [])

  useEffect(() => {
    if (!active) {
      panel.current?.querySelectorAll('audio').forEach(player => player.pause())
      return
    }
    let current = true
    void client.balance().then(value => {
      if (current) setBalance(value)
    }).catch(() => {
      if (current) setError('Could not load the simulated balance.')
    })
    return () => { current = false }
  }, [active, client])

  useEffect(() => {
    if (!active || (!operatorManaged && !watchCapacity) || !client.capacity) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const observed = await client.capacity!()
        if (current) setCapacity(observed)
      } catch {
        if (current) setCapacity(null)
      } finally {
        if (current && Date.now() < (client.operatorSessionExpiresAt ?? Infinity)) timer = setTimeout(poll, 800)
      }
    }
    void poll()
    return () => { current = false; clearTimeout(timer) }
  }, [active, client, operatorManaged, watchCapacity])

  async function startWorker() {
    if (!client.capacity || starting) return
    setStarting(true)
    setError('')
    setWatchCapacity(true)
    try {
      const started = await client.capacity(true)
      if (alive.current) setCapacity(started)
    } catch {
      if (alive.current) setError('Could not confirm the start request. Check the worker status before trying again.')
    } finally {
      if (alive.current) setStarting(false)
    }
  }

  function cancelAttempt(attempt: PreviewAttempt) {
    attempt.cancelled = true
    if (attempt.id && !attempt.cancellation) {
      attempt.cancellation = client.cancel(attempt.id)
      void attempt.cancellation.catch(() => {})
    }
    return attempt.cancellation
  }

  async function generate(existingId?: string) {
    if (pending.current || (!existingId && (!consent || submissionUnconfirmed || balance === null ||
      balance < 1 || !capacityAllowsSubmit))) return
    const deadline = client.operatorSessionExpiresAt ?? Date.now() + 30 * 60_000
    const attempt: PreviewAttempt = { cancelled: false }
    pending.current = attempt
    setBusy(true)
    onBusyChange(true)
    setCanCancel(true)
    setError('')
    setStatus('Submitting preview…')
    try {
      const id = existingId ?? await client.submit()
      attempt.id = id
      while (!attempt.cancelled && Date.now() < deadline) {
        const state = await client.status(id)
        if (attempt.cancelled) break
        if (state === 'succeeded') {
          const audio = await client.audio(id)
          if (!alive.current || attempt.cancelled) break
          const url = URL.createObjectURL(audio)
          urls.current.push(url)
          setTakes(current => [...current, { id, url }])
          setStatus('Sample ready')
          return
        }
        if (state !== 'queued' && state !== 'running') {
          attempt.id = undefined
          throw new Error('The preview job did not complete.')
        }
        setStatus(state === 'queued' ? 'Queued in simulation…' : 'Running in simulation…')
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(500, deadline - Date.now()))))
      }
      if (attempt.cancelled && (alive.current || attempt.cancellation)) {
        const result = await cancelAttempt(attempt)
        if (result === 'queued' || result === 'running') throw new Error('Cancellation unconfirmed')
        if (alive.current) {
          setStatus(result === 'succeeded' ? 'The preview completed before it could be stopped.' : 'Preview stopped')
        }
      } else if (alive.current) {
        throw new Error('The preview job timed out.')
      }
    } catch (caught) {
      let unconfirmed = caught instanceof Error && caught.message === 'submission_unconfirmed'
      if (attempt.id && (alive.current || !operatorManaged || attempt.cancellation)) {
        const state = await cancelAttempt(attempt)?.catch(() => null)
        unconfirmed ||= !state || state === 'queued' || state === 'running'
      }
      if (alive.current) {
        setStatus('')
        if (unconfirmed) setSubmissionUnconfirmed(true)
        setError(unconfirmed
          ? operatorManaged
            ? 'The job outcome could not be confirmed. Reopen the Step 6 preview to check recovery.'
            : 'The job outcome could not be confirmed. Restart the offline preview server to reset the simulation.'
          : 'The preview could not finish. Earlier samples are still available.')
      }
    } finally {
      const value = await client.balance().catch(() => null)
      if (pending.current === attempt) pending.current = null
      if (alive.current) {
        setBalance(value)
        setBusy(false)
        setCanCancel(false)
        onBusyChange(false)
      }
    }
  }

  useEffect(() => {
    if (active && recoveredJobId && !resumed.current) {
      resumed.current = true
      void generate(recoveredJobId)
    }
  }, [active, recoveredJobId])

  return (
    <div ref={panel} hidden={!active} className="mt-5 space-y-4">
      <div className="panel-inset space-y-2 p-4">
        <p className="text-sm font-semibold text-white">Cloud AI simulation</p>
        <p className="helper-text">Cloud AI will use prepaid credits. This preview uses a synthetic reference and test credits.</p>
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-ink-soft">
          <div><dt className="text-xs text-ink-muted">Test balance</dt><dd>{balance ?? 'Unavailable'}</dd></div>
          <div><dt className="text-xs text-ink-muted">Simulated cost</dt><dd>1 test credit</dd></div>
        </dl>
      </div>
      {client.capacity && (
        <div className="space-y-2">
          <p className="helper-text" role="status">
            {operatorManaged && 'The GPU is started by the operator. '}
            {operatorManaged && !capacity ? 'Checking worker availability.' : capacity ? capacityLabel[capacity.phase] : starting ? capacityLabel.starting : 'Request Cloud AI to check worker availability.'}
            {capacity?.downloadPercent !== undefined && ` ${capacity.downloadPercent}%`}
          </p>
          {!operatorManaged && (!capacity || capacity.phase === 'stopped') && (
            <button type="button" className="btn-secondary" disabled={starting || balance === null || balance < 1}
              onClick={() => void startWorker()}>Start shared worker</button>
          )}
        </div>
      )}
      <label className="flex items-start gap-2 text-sm text-ink-soft">
        <input type="checkbox" className="mt-1 accent-accent" checked={consent} disabled={busy}
          onChange={event => setConsent(event.target.checked)} />
        <span>I agree to process the synthetic reference in this Cloud AI simulation.</span>
      </label>
      <p className="sr-only" role="status">{status}</p>
      {status && <p className="helper-text" aria-hidden="true">{status}</p>}
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary" disabled={!consent || submissionUnconfirmed || busy || balance === null || balance < 1
          || !capacityAllowsSubmit}
          onClick={() => void generate()}>
          {takes.length ? 'Simulate another generation' : 'Simulate generation'}
        </button>
        {busy && (
          <button type="button" className="btn-secondary" disabled={!canCancel} onClick={() => {
            if (pending.current) void cancelAttempt(pending.current)
            setCanCancel(false)
            setStatus('Stopping preview…')
          }}>Stop preview</button>
        )}
      </div>
      {takes.map((take, index) => (
        <div key={take.id} className="panel-inset space-y-2 p-3">
          <p className="text-sm text-white">Synthetic sample {index + 1}</p>
          <audio className="w-full" src={take.url} controls preload="metadata" aria-label={`Synthetic sample ${index + 1}`} />
        </div>
      ))}
    </div>
  )
}
