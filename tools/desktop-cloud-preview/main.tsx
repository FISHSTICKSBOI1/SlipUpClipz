import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AIVoiceDialog } from '../../src/components/clips/AIVoiceDialog'
import type { CloudAiPreview } from '../../src/components/clips/CloudAiPreviewPanel'
import { saveAudioBlob } from '../../src/lib/audioStorage'
import referenceUrl from '../gpu-smoke/reference.espeak-ng.wav?url'
import '../../src/index.css'

const id = 'offline-ai-clone-fixture'
const transcript = 'The little paper boat sailed across the quiet pond.'
const sample = await fetch(referenceUrl).then(response => response.blob())
await saveAudioBlob(id, sample, 'audio/wav')

// This page has no Electron privileges and uses its own localhost IndexedDB.
Object.defineProperty(window, 'electronAPI', {
  value: {
    window: {},
    ai: {
      health: async () => ({ ready: true }),
      transcribe: async () => ({ text: transcript }),
      generate: async () => new Uint8Array(await sample.arrayBuffer()),
    },
  },
})

async function request(path: string, method = 'GET') {
  const response = await fetch(`/__desktop-cloud-preview/cloud-ai${path}`, {
    method, credentials: 'omit', signal: AbortSignal.timeout(3000),
    ...(method === 'POST' && { headers: { 'X-SlipUpClipz-Preview-Consent': 'synthetic-reference' } }),
  }).catch(() => {
    throw new Error(method === 'POST' ? 'submission_unconfirmed' : 'Simulation request failed')
  })
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.error === 'submission_unconfirmed' ? error.error : 'Simulation request failed')
  }
  return response
}

const client: CloudAiPreview = {
  balance: async () => (await (await request('/balance')).json()).available,
  capacity: async start => (await request('/capacity', start ? 'POST' : 'GET')).json(),
  submit: async () => {
    const response = await request('/jobs', 'POST')
    const job = await response.json().catch(() => null)
    if (typeof job?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(job.id)) {
      throw new Error('submission_unconfirmed')
    }
    return job.id
  },
  status: async jobId => (await (await request(`/jobs/${jobId}`)).json()).status,
  audio: async jobId => (await request(`/jobs/${jobId}/audio`)).blob(),
  cancel: async jobId => (await (await request(`/jobs/${jobId}`, 'DELETE')).json()).status,
}

function Preview() {
  const [open, setOpen] = useState(true)
  const [saved, setSaved] = useState<string[]>([])
  const includeCloud = !new URLSearchParams(location.search).has('local-only')
  return (
    <main className="p-6">
      <h1>Offline AI Clone preview</h1>
      <p className="helper-text">Both modes use synthetic samples in this preview.</p>
      <button className="btn-secondary mt-4" type="button" onClick={() => setOpen(true)}>Open AI Clone</button>
      {open && (
        <AIVoiceDialog
          clip={{ id, name: 'Synthetic reference', createdAt: 0, durationMs: 3533 }}
          cloudPreview={includeCloud ? client : undefined}
          existingNames={saved}
          onClose={() => setOpen(false)}
          onSave={async (_wav, name) => { setSaved(current => [...current, name]) }}
        />
      )}
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Preview />)
