import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, PointerEvent } from 'react'
import { Link } from 'react-router-dom'
import { SITE } from '../config/site'
import { useHydrated } from '../lib/useHydrated'
import { decodeAudioFile } from './audioFile'
import { encodeWav, trimAudio } from './audioProcessing'
import { ToolLayout } from './ToolLayout'
import { MAX_CLIP_SECONDS, MAX_FILE_MIB } from './toolLimits'

type Edge = 'start' | 'end'

function TimeInput({ label, value, max, change }: { label: string; value: number; max: number; change: (seconds: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <label className="tool-field">
      {label}
      <input type="number" min="0" max={max} step="any" inputMode="decimal"
        value={draft ?? Number(value.toFixed(3))}
        onChange={(event) => {
          const { value: text, valueAsNumber } = event.currentTarget
          setDraft(text)
          if (Number.isFinite(valueAsNumber)) change(valueAsNumber)
        }}
        onBlur={() => setDraft(null)} />
    </label>
  )
}

function WaveSelection({ audio, start, end, move }: {
  audio: AudioBuffer; start: number; end: number; move: (edge: Edge, frame: number) => void
}) {
  const wave = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!canvas.current) return
    const { width, height } = canvas.current
    const drawing = canvas.current.getContext('2d')
    if (!drawing) return
    const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index))
    drawing.clearRect(0, 0, width, height)
    drawing.strokeStyle = '#b9a3ff'
    drawing.beginPath()
    for (let x = 0; x < width; x++) {
      let min = 0
      let max = 0
      const from = Math.floor(x * audio.length / width)
      const to = Math.max(from + 1, Math.floor((x + 1) * audio.length / width))
      for (const channel of channels) {
        for (let frame = from; frame < to; frame++) {
          min = Math.min(min, channel[frame])
          max = Math.max(max, channel[frame])
        }
      }
      drawing.moveTo(x + .5, (1 - Math.min(1, max)) * (height - 1) / 2)
      drawing.lineTo(x + .5, (1 - Math.max(-1, min)) * (height - 1) / 2 + 1)
    }
    drawing.stroke()
  }, [audio])

  function drag(event: PointerEvent<HTMLSpanElement>, edge: Edge) {
    const bounds = wave.current?.getBoundingClientRect()
    if (bounds?.width) move(edge, Math.round((event.clientX - bounds.left) / bounds.width * audio.length))
  }

  return (
    <div className="tool-wave-editor" ref={wave} aria-hidden="true">
      <canvas className="tool-wave" ref={canvas} width={1000} height={118} />
      <span className="tool-wave-selection" style={{ left: start / audio.length * 100 + '%', right: (audio.length - end) / audio.length * 100 + '%' }} />
      {(['start', 'end'] as const).map((edge) => (
        <span key={edge} className={'tool-wave-handle tool-wave-handle-' + edge}
          style={{ left: (edge === 'start' ? start : end) / audio.length * 100 + '%' }}
          onPointerDown={(event) => {
            if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) drag(event, edge)
          }} />
      ))}
    </div>
  )
}

export function AudioTrimmerPage() {
  const ready = useHydrated()
  const [file, setFile] = useState<{ name: string; audio: AudioBuffer } | null>(null)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [fadeIn, setFadeIn] = useState(0)
  const [fadeOut, setFadeOut] = useState(0)
  const [normalize, setNormalize] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const context = useRef<AudioContext | null>(null)
  const loading = useRef<AbortController | null>(null)
  const source = useRef<AudioBufferSourceNode | null>(null)
  const previewGeneration = useRef(0)

  useEffect(() => () => {
    loading.current?.abort()
    previewGeneration.current++
    if (source.current) source.current.onended = null
    if (context.current) void context.current.close().catch(() => {})
    context.current = null
    source.current = null
  }, [])

  function stopPreview() {
    previewGeneration.current++
    const node = source.current
    if (node) {
      node.onended = null
      node.stop()
      node.disconnect()
      source.current = null
    }
    setPlaying(false)
  }

  async function openFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget
    const selected = input.files?.[0]
    input.value = ''
    if (!selected) return

    stopPreview()
    loading.current?.abort()
    const request = new AbortController()
    loading.current = request
    setFile(null)
    setError('')
    setMessage('Reading audio…')
    try {
      if (!window.AudioContext) throw new Error('This browser does not support local audio editing.')
      context.current ??= new AudioContext()
      const audio = await decodeAudioFile(selected, context.current, request.signal)
      if (request.signal.aborted) return
      setStart(0)
      setEnd(audio.length)
      setFadeIn(0)
      setFadeOut(0)
      setNormalize(false)
      setFile({ name: selected.name, audio })
      setMessage('Audio ready to trim.')
    } catch (reason) {
      if (request.signal.aborted) return
      setMessage('')
      setError(reason instanceof Error ? reason.message : 'Could not open the file.')
    }
  }

  function move(edge: Edge, frame: number) {
    if (!file) return
    stopPreview()
    if (edge === 'start') setStart(Math.max(0, Math.min(end - 1, frame)))
    else setEnd(Math.min(file.audio.length, Math.max(start + 1, frame)))
    setMessage('')
  }

  function editedAudio(audio: AudioBuffer) {
    return trimAudio(Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index)), {
      start: start / audio.sampleRate,
      end: end / audio.sampleRate,
      sampleRate: audio.sampleRate,
      fadeIn,
      fadeOut,
      normalize,
    })
  }

  async function preview() {
    if (!file || !context.current) return
    stopPreview()
    setError('')
    const generation = previewGeneration.current
    const player = context.current
    try {
      await player.resume()
      if (previewGeneration.current !== generation) return
      const channels = editedAudio(file.audio)
      const buffer = player.createBuffer(channels.length, channels[0].length, file.audio.sampleRate)
      channels.forEach((channel, index) => buffer.copyToChannel(channel, index))
      const node = player.createBufferSource()
      node.buffer = buffer
      node.connect(player.destination)
      node.onended = () => {
        node.disconnect()
        if (source.current === node) {
          source.current = null
          setPlaying(false)
        }
      }
      node.start()
      source.current = node
      setPlaying(true)
    } catch {
      if (previewGeneration.current === generation) setError('Could not play the selection. Check your browser audio and try again.')
    }
  }

  function exportWav() {
    if (!file) return
    setError('')
    try {
      const wav = encodeWav(editedAudio(file.audio), file.audio.sampleRate)
      const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
      const link = document.createElement('a')
      link.href = url
      link.download = (file.name.replace(/\.[^.]+$/, '') || 'audio') + '-trimmed.wav'
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setMessage('WAV download requested.')
    } catch {
      setMessage('')
      setError('Could not create the WAV. Try a shorter selection.')
    }
  }

  const rate = file?.audio.sampleRate ?? 1
  const duration = (end - start) / rate
  return (
    <ToolLayout title="Audio trimmer" path={SITE.paths.audioTrimmer}
      description="Cut a local audio file to the section you want, preview the edit, and save a WAV for your soundboard or project.">
      <section className="tool-panel panel tool-stack" aria-labelledby="trim-editor-title">
        <h2 id="trim-editor-title">Trim your audio</h2>
        <label className="tool-field">
          Open audio file
          <input type="file" accept="audio/*,.wav,.mp3,.m4a,.ogg,.flac,.opus,.webm" aria-describedby="trim-limits" disabled={!ready} onChange={(event) => void openFile(event)} />
        </label>
        <p className="tool-note" id="trim-limits">Up to {MAX_FILE_MIB} MiB and {MAX_CLIP_SECONDS} seconds. Mono or stereo. Supported formats depend on your browser.</p>
        {file && (
          <>
            <p className="tool-filename"><strong>{file.name}</strong> · {file.audio.duration.toFixed(3)} s · {rate.toLocaleString('en-US')} Hz</p>
            <p className="tool-note">Drag the upper start or lower end handle. You can also use the arrow keys on each slider or enter times in seconds.</p>
            <WaveSelection audio={file.audio} start={start} end={end} move={move} />
            <div className="tool-grid">
              {(['start', 'end'] as const).map((edge) => (
                <label key={edge} className="tool-field">
                  {edge === 'start' ? 'Start handle' : 'End handle'}
                  <input type="range" min="0" max={file.audio.length} step="1"
                    value={edge === 'start' ? start : end}
                    aria-valuetext={((edge === 'start' ? start : end) / rate).toFixed(4) + ' seconds'}
                    onKeyDown={(event) => {
                      const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0
                      if (direction) {
                        event.preventDefault()
                        move(edge, (edge === 'start' ? start : end) + direction * Math.round(rate / 100))
                      }
                    }}
                    onChange={(event) => move(edge, event.currentTarget.valueAsNumber)} />
                </label>
              ))}
            </div>
            <div className="tool-grid">
              <TimeInput label="Start time (seconds)" value={start / rate} max={file.audio.duration} change={(seconds) => move('start', Math.round(seconds * rate))} />
              <TimeInput label="End time (seconds)" value={end / rate} max={file.audio.duration} change={(seconds) => move('end', Math.round(seconds * rate))} />
            </div>
            <p>Selection length · {duration.toFixed(3)} s</p>
            <div className="tool-grid">
              <TimeInput label="Fade in (seconds)" value={Math.min(fadeIn, duration)} max={duration} change={(seconds) => { stopPreview(); setFadeIn(Math.max(0, Math.min(duration, seconds))) }} />
              <TimeInput label="Fade out (seconds)" value={Math.min(fadeOut, duration)} max={duration} change={(seconds) => { stopPreview(); setFadeOut(Math.max(0, Math.min(duration, seconds))) }} />
            </div>
            <label className="tool-check">
              <input type="checkbox" checked={normalize} onChange={(event) => { stopPreview(); setNormalize(event.currentTarget.checked) }} />
              Normalize peak to −1 dBFS
            </label>
            <div className="tool-actions">
              <button className="tool-button" type="button" onClick={() => playing ? stopPreview() : void preview()}>{playing ? 'Stop preview' : 'Preview selection'}</button>
              <button className="tool-button tool-button-primary" type="button" onClick={exportWav}>Download WAV</button>
            </div>
          </>
        )}
        <p role="status" hidden={!message}>{message}</p>
        <p role="alert" className="tool-error" hidden={!error}>{error}</p>
        <noscript><p className="tool-note">Enable JavaScript to edit audio in this tab.</p></noscript>
      </section>
      <section className="tool-stack tool-copy">
        <h2>Make a clean cut</h2>
        <p>Leave a little room around the first and last sounds you want to keep. A short fade can soften a click at a cut, and a longer fade can ease out background noise. Peak normalization adjusts the whole selection after the fades. Similar peaks can still sound different in volume, and normalization cannot repair clipping already in the file.</p>
        <p>Exports are 16-bit PCM WAV. Mono and stereo stay in their original channel layout. Your browser decodes audio at its audio context’s sample rate, so it may resample the source. <Link to={SITE.paths.help + '/capture-trim-replay-first-clip'} className="tool-link">Learn the SlipUpClipz capture and soundboard workflow</Link>.</p>
      </section>
      <section className="tool-stack">
        <h2>Audio stays on your device</h2>
        <p className="tool-copy">The tool reads the file, applies your edits and builds the WAV in this tab. It does not upload your file, its name or the result. It leaves the original file in place and writes a separate download when you choose Download WAV.</p>
      </section>
    </ToolLayout>
  )
}
