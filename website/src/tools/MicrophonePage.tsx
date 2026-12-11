import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { SITE } from '../config/site'
import { useHydrated } from '../lib/useHydrated'
import { measureLevels } from './audioProcessing'
import { ToolLayout } from './ToolLayout'
import { MAX_RECORDING_SECONDS } from './toolLimits'

type Capture = {
  stream: MediaStream
  context: AudioContext
  frame: number
}

function drawWave(canvas: HTMLCanvasElement | null, samples: Float32Array) {
  const drawing = canvas?.getContext('2d')
  if (!canvas || !drawing) return
  const { width, height } = canvas
  drawing.clearRect(0, 0, width, height)
  drawing.beginPath()
  drawing.strokeStyle = '#b9a3ff'
  drawing.lineWidth = 2
  for (let x = 0; x < width; x++) {
    const sample = samples[Math.floor(x * samples.length / width)] || 0
    const y = (1 - Math.max(-1, Math.min(1, sample))) * (height - 2) / 2 + 1
    if (x === 0) drawing.moveTo(x, y)
    else drawing.lineTo(x, y)
  }
  drawing.stroke()
}

function micError(reason: unknown) {
  if (reason instanceof DOMException) {
    if (reason.name === 'NotAllowedError' || reason.name === 'SecurityError') {
      return 'Microphone access was blocked. Allow it in this site’s browser permissions and in your operating system, then try again.'
    }
    if (reason.name === 'NotFoundError') return 'No microphone was found. Connect one and check your system’s input device.'
    if (reason.name === 'NotReadableError' || reason.name === 'AbortError') {
      return 'The microphone could not open. Check the system input and close any app that has exclusive control of the device.'
    }
  }
  return 'The microphone could not start. Check your input device or try another browser.'
}

const formatLevel = (value: number) => Number.isFinite(value) ? value.toFixed(1) + ' dBFS' : '−∞ dBFS'
const SILENCE = measureLevels(new Float32Array(0))

export function MicrophonePage() {
  const ready = useHydrated()
  const [phase, setPhase] = useState<'idle' | 'pending' | 'live'>('idle')
  const [levels, setLevels] = useState(SILENCE)
  const [clipped, setClipped] = useState(false)
  const [recording, setRecording] = useState(false)
  const [canRecord, setCanRecord] = useState(true)
  const [sample, setSample] = useState('')
  const [status, setStatus] = useState('Microphone is off.')
  const [error, setError] = useState('')
  const canvas = useRef<HTMLCanvasElement>(null)
  const player = useRef<HTMLAudioElement>(null)
  const generation = useRef(0)
  const capture = useRef<Capture | null>(null)
  const take = useRef<MediaRecorder | null>(null)
  const timer = useRef(0)
  const sampleUrl = useRef('')

  const release = useCallback((discard: boolean) => {
    generation.current++
    player.current?.pause()
    const recorder = take.current
    window.clearTimeout(timer.current)
    if (recorder) {
      if (discard) {
        recorder.onstop = null
        recorder.ondataavailable = null
        recorder.onerror = null
        take.current = null
      }
      if (recorder.state !== 'inactive') recorder.stop()
    }
    const current = capture.current
    capture.current = null
    if (current) {
      window.cancelAnimationFrame(current.frame)
      current.stream.getTracks().forEach((track) => track.stop())
      void current.context.close().catch(() => {})
    }
    if (discard && sampleUrl.current) {
      URL.revokeObjectURL(sampleUrl.current)
      sampleUrl.current = ''
    }
  }, [])

  const stop = useCallback((message = 'Microphone is off.') => {
    release(false)
    setPhase('idle')
    setStatus(message)
  }, [release])

  useEffect(() => {
    const onPageHide = () => {
      release(true)
      setPhase('idle')
      setRecording(false)
      setSample('')
      setStatus('Microphone is off.')
    }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      release(true)
    }
  }, [release])

  async function start() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
      setError('Microphone capture requires HTTPS and a browser that supports microphone access.')
      return
    }
    const request = ++generation.current
    setPhase('pending')
    setStatus('Waiting for microphone permission…')
    setError('')
    setClipped(false)
    setLevels(SILENCE)
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 1 } },
      })
      if (request !== generation.current) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const context = new AudioContext()
      const current: Capture = { stream, context, frame: 0 }
      capture.current = current
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (capture.current === current) stop('Microphone disconnected. Start again after reconnecting it.')
        }, { once: true })
      }
      const analyser = context.createAnalyser()
      analyser.fftSize = 2048
      context.createMediaStreamSource(stream).connect(analyser)
      await context.resume()
      if (capture.current !== current) return
      setCanRecord(typeof MediaRecorder !== 'undefined')
      setPhase('live')
      setStatus('Microphone is live.')
      const samples = new Float32Array(analyser.fftSize)
      let lastUpdate = -Infinity
      let clippingSeen = false
      function frame(time: number) {
        analyser.getFloatTimeDomainData(samples)
        drawWave(canvas.current, samples)
        const measurement = measureLevels(samples)
        if (measurement.clipping && !clippingSeen) {
          clippingSeen = true
          setClipped(true)
        }
        if (time - lastUpdate >= 125) {
          setLevels(measurement)
          lastUpdate = time
        }
        current.frame = window.requestAnimationFrame(frame)
      }
      current.frame = window.requestAnimationFrame(frame)
    } catch (reason) {
      if (request !== generation.current) return
      if (capture.current) release(false)
      else stream?.getTracks().forEach((track) => track.stop())
      setError(micError(reason))
      setPhase('idle')
      setStatus('Microphone is off.')
    }
  }

  function finishRecording() {
    const recorder = take.current
    if (recorder?.state === 'recording') recorder.stop()
  }

  function record() {
    if (!capture.current || take.current || !canRecord) return
    player.current?.pause()
    setError('')
    const chunks: Blob[] = []
    try {
      const recorder = new MediaRecorder(capture.current.stream)
      recorder.ondataavailable = ({ data }) => { if (data.size) chunks.push(data) }
      recorder.onerror = () => {
        if (take.current !== recorder) return
        window.clearTimeout(timer.current)
        take.current = null
        setRecording(false)
        setError('This recording could not finish. Try recording again.')
      }
      recorder.onstop = () => {
        if (take.current !== recorder) return
        window.clearTimeout(timer.current)
        take.current = null
        setRecording(false)
        if (!chunks.length) {
          setError('No sample was captured. Record again and speak for a few seconds.')
          return
        }
        const url = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType || chunks[0].type }))
        if (sampleUrl.current) URL.revokeObjectURL(sampleUrl.current)
        sampleUrl.current = url
        setSample(url)
      }
      recorder.start()
      take.current = recorder
      setRecording(true)
      timer.current = window.setTimeout(finishRecording, MAX_RECORDING_SECONDS * 1000)
    } catch {
      setError('This browser could not start a recording. The level meter is still available.')
    }
  }

  return (
    <ToolLayout title="Microphone and level test" path={SITE.paths.microphoneTest}
      description="Check the signal from your browser’s microphone, watch its live waveform, and listen to a short sample.">
      <section className="tool-panel panel tool-stack" aria-labelledby="meter-title">
        <h2 id="meter-title">Test your microphone</h2>
        <div className="tool-actions">
          {phase === 'idle'
            ? <button type="button" className="tool-button tool-button-primary" disabled={!ready} onClick={() => void start()}>Start microphone</button>
            : <button type="button" className="tool-button" onClick={() => stop()}>{phase === 'pending' ? 'Cancel microphone start' : 'Stop microphone'}</button>}
          <p role="status">{status}</p>
        </div>
        <p className="tool-note">Allow microphone access when your browser asks. To use another input, change the default microphone in your browser or system, then restart the test.</p>
        <p role="alert" className="tool-error" hidden={!error}>{error}</p>
        {phase === 'live' && (
          <>
            <canvas ref={canvas} className="tool-wave" width={800} height={118} aria-hidden="true" />
            <dl className="tool-grid" aria-label="Live microphone levels">
              <div className="tool-meter"><dt>Peak</dt><dd>{formatLevel(levels.peakDbfs)}</dd></div>
              <div className="tool-meter"><dt>RMS</dt><dd>{formatLevel(levels.rmsDbfs)}</dd></div>
              <div className="tool-meter"><dt>Clipping</dt><dd role="status">{clipped ? 'Clipping detected' : 'No clipping detected'}</dd></div>
            </dl>
            <div className="tool-actions">
              {canRecord ? (
                <button type="button" className="tool-button" onClick={recording ? finishRecording : record}>
                  {recording ? 'Stop recording' : 'Record a 5-second sample'}
                </button>
              ) : <p className="tool-note">Recording is unavailable in this browser.</p>}
              {recording && <p role="status">Recording sample…</p>}
            </div>
          </>
        )}
        {sample && !recording && (
          <div className="tool-stack">
            <h3>Play back your sample</h3>
            <audio ref={player} src={sample} controls aria-label="Recorded microphone sample" />
          </div>
        )}
        <noscript><p className="tool-note">Enable JavaScript to start the microphone test.</p></noscript>
      </section>
      <section className="tool-stack tool-copy">
        <h2>Read the levels</h2>
        <p>Peak shows the highest sample in a short window. RMS tracks the average signal energy over that window, so it usually increases when you speak steadily. Both use dBFS, where 0 is digital full scale. The clipping warning stays on until you start a new test if the meter sees samples reach full scale. If it appears, lower your input gain and try again.</p>
        <p>Test from the distance you normally use. If the meter never moves, check your hardware mute switch, the default input device and site permission. Browser or driver processing can affect the readings. If your voice works here but goes silent when you play a soundboard pad, <Link className="tool-link" to={SITE.paths.discordSetup}>check your Discord routing</Link>.</p>
      </section>
      <section className="tool-stack">
        <h2>Microphone privacy</h2>
        <p className="tool-copy">Capture starts after you choose Start microphone and the browser grants permission. Samples and meter readings stay in this tab and are never uploaded. Stop microphone releases the tool’s input and stops recording. A finished sample can still be played after stopping and is discarded when you leave this tool or replace it.</p>
      </section>
    </ToolLayout>
  )
}
