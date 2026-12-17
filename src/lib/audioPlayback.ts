import { getAudioBlob } from './audioStorage'

let activeAudio: HTMLAudioElement | null = null
let activeObjectUrl: string | null = null
let playbackRequest = 0

function cleanupActiveAudio() {
  if (activeAudio) {
    activeAudio.onended = null
    activeAudio.onerror = null
    activeAudio.pause()
  }
  activeAudio = null
  if (activeObjectUrl) {
    URL.revokeObjectURL(activeObjectUrl)
    activeObjectUrl = null
  }
}

export function stopPlayback(): void {
  playbackRequest += 1
  cleanupActiveAudio()
}

export async function playClipAudio(
  clipId: string,
  onEnded: () => void,
): Promise<boolean> {
  const request = ++playbackRequest
  cleanupActiveAudio()
  const finish = () => {
    if (request !== playbackRequest) return
    stopPlayback()
    onEnded()
  }

  try {
    const blob = await getAudioBlob(clipId)
    if (request !== playbackRequest) return false
    if (!blob) {
      finish()
      return false
    }

    activeObjectUrl = URL.createObjectURL(blob)
    const audio = new Audio(activeObjectUrl)
    activeAudio = audio
    audio.onended = finish
    audio.onerror = finish
    await audio.play()
    return request === playbackRequest
  } catch {
    finish()
    return false
  }
}
