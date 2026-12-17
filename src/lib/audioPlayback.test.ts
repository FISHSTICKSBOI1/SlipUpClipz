import assert from 'node:assert/strict'
import { afterEach, beforeEach, it, mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { playClipAudio, stopPlayback } from './audioPlayback.js'

const reads = new Map<string, (blob?: Blob) => void>()
const players: FakeAudio[] = []
let rejectPlay = false
const originalAudio = Object.getOwnPropertyDescriptor(globalThis, 'Audio')
const originalIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')

class FakeAudio {
  onended: (() => void) | null = null
  onerror: (() => void) | null = null
  pause = mock.fn()

  constructor() {
    players.push(this)
  }

  async play() {
    if (rejectPlay) throw new Error('Playback blocked')
  }
}

beforeEach(() => {
  reads.clear()
  players.length = 0
  rejectPlay = false
  Object.defineProperty(globalThis, 'Audio', { configurable: true, value: FakeAudio })
  const indexedDB = {
    open() {
      const openRequest = {
        onsuccess: () => {},
        result: {
          close() {},
          transaction: () => ({
            objectStore: () => ({
              get(id: string) {
                const request = {
                  onsuccess: () => {},
                  result: undefined as { blob: Blob } | undefined,
                }
                reads.set(id, (blob) => {
                  request.result = blob && { blob }
                  request.onsuccess()
                })
                return request
              },
            }),
          }),
        },
      }
      queueMicrotask(() => openRequest.onsuccess())
      return openRequest
    },
  }
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: indexedDB })
})

afterEach(() => {
  stopPlayback()
  if (originalAudio) Object.defineProperty(globalThis, 'Audio', originalAudio)
  else Reflect.deleteProperty(globalThis, 'Audio')
  if (originalIndexedDB) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDB)
  else Reflect.deleteProperty(globalThis, 'indexedDB')
})

it('does not start playback if stopped before the clip loads', async () => {
  const ended = mock.fn()
  const pending = playClipAudio('clip', ended)
  stopPlayback()
  await setImmediate()
  reads.get('clip')!(new Blob())
  assert.equal(await pending, false)
  assert.equal(players.length, 0)
  assert.equal(ended.mock.callCount(), 0)
})

it('keeps the newer clip playing when an older read completes later', async () => {
  const olderEnded = mock.fn()
  const newerEnded = mock.fn()
  const older = playClipAudio('older', olderEnded)
  const newer = playClipAudio('newer', newerEnded)
  await setImmediate()
  reads.get('newer')!(new Blob())
  assert.equal(await newer, true)
  reads.get('older')!(new Blob())
  assert.equal(await older, false)
  assert.equal(players.length, 1)
  assert.equal(players[0].pause.mock.callCount(), 0)
  assert.equal(olderEnded.mock.callCount(), 0)
  players[0].onended?.()
  assert.equal(newerEnded.mock.callCount(), 1)
})

it('cleans up and reports a rejected play request', async () => {
  rejectPlay = true
  const ended = mock.fn()
  const pending = playClipAudio('clip', ended)
  await setImmediate()
  reads.get('clip')!(new Blob())
  assert.equal(await pending, false)
  assert.equal(players[0].pause.mock.callCount(), 1)
  assert.equal(players[0].onerror, null)
  assert.equal(ended.mock.callCount(), 1)
})
