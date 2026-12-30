import { VOICE_PAUSE } from '../data/voicePause'

export function VoicePauseNotice({ pricing = false }: { pricing?: boolean }) {
  return (
    <div role="note" className="panel mt-6 max-w-3xl p-4 text-sm leading-relaxed text-slate-200">
      <p className="font-semibold text-white">{VOICE_PAUSE.title}</p>
      <p className="mt-1">{VOICE_PAUSE.body}</p>
      {pricing ? <p className="mt-1">{VOICE_PAUSE.pricing}</p> : null}
    </div>
  )
}
