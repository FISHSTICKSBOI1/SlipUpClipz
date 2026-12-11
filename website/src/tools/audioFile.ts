import { MAX_CLIP_SECONDS, MAX_FILE_MIB } from './toolLimits'

function checkDuration(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('The file has no readable audio duration.')
  }
  if (duration > MAX_CLIP_SECONDS) {
    throw new Error('Choose an audio file that is ' + MAX_CLIP_SECONDS + ' seconds or shorter.')
  }
}

function readDuration(file: File, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const audio = new Audio()
    const url = URL.createObjectURL(file)
    const timer = window.setTimeout(() => finish(null), 12_000)
    const onAbort = () => finish(null)
    function finish(duration: number | null) {
      window.clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      audio.onloadedmetadata = null
      audio.onerror = null
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      if (duration !== null) resolve(duration)
      else reject(new Error('This browser could not read the file. Try a playable WAV or MP3.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => finish(audio.duration)
    audio.onerror = () => finish(null)
    audio.src = url
  })
}

export async function decodeAudioFile(file: File, context: AudioContext, signal: AbortSignal) {
  if (file.size > MAX_FILE_MIB * 1024 * 1024) {
    throw new Error('Choose a file no larger than ' + MAX_FILE_MIB + ' MiB.')
  }
  if (!file.size) throw new Error('This file is empty. Choose an audio file with sound.')

  checkDuration(await readDuration(file, signal))
  signal.throwIfAborted()
  const data = await file.arrayBuffer()
  signal.throwIfAborted()
  const buffer = await context.decodeAudioData(data).catch(() => {
    throw new Error('This browser could not decode the audio. Try a playable WAV or MP3.')
  })
  checkDuration(buffer.duration)
  if (buffer.numberOfChannels > 2) throw new Error('Choose a mono or stereo file.')
  return buffer
}
