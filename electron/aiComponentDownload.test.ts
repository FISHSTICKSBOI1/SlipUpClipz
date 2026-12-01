import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { downloadArchive, partialArchiveBytes } from './aiComponentDownload.js'

const root = mkdtempSync(path.join(tmpdir(), 'slipup-download-'))
after(() => rmSync(root, { recursive: true, force: true }))
const url = 'https://example.test/runtime.tar'
const encode = (value: string) => new TextEncoder().encode(value)

function response(body: string | ReadableStream<Uint8Array>, status = 200, range?: string): Response {
  return new Response(body, { status, headers: range ? { 'Content-Range': range } : {} })
}

test('retains streamed bytes on interruption and resumes in a new download call', async () => {
  const target = path.join(root, 'resume.tar')
  const interrupted = new AbortController()
  let sent = false
  await assert.rejects(downloadArchive(url, target, 6, interrupted.signal, (percent) => {
    if (percent === 50) interrupted.abort()
  }, async () => response(new ReadableStream({
    pull(stream) {
      if (!sent) stream.enqueue(encode('abc'))
      sent = true
    },
  }))), /canceled/i)
  assert.equal(partialArchiveBytes(target, 6), 3)
  const progress: number[] = []
  await downloadArchive(url, target, 6, new AbortController().signal, (value) => progress.push(value),
    async (_url, init) => {
      assert.equal(new Headers(init?.headers).get('Range'), 'bytes=3-')
      return response('def', 206, 'bytes 3-5/6')
    })
  assert.deepEqual(progress, [50, 100])
  assert.equal(readFileSync(target, 'utf8'), 'abcdef')
})

test('retries a broken stream with the bytes written during the first attempt', async () => {
  const target = path.join(root, 'retry.tar')
  let attempt = 0
  await downloadArchive(url, target, 6, new AbortController().signal, () => {}, async (_url, init) => {
    const range = new Headers(init?.headers).get('Range')
    if (++attempt === 1) {
      assert.equal(range, null)
      let first = true
      return response(new ReadableStream({
        pull(stream) {
          if (first) stream.enqueue(encode('abc'))
          else stream.error(new Error('connection lost'))
          first = false
        },
      }, { highWaterMark: 0 }))
    }
    assert.equal(range, 'bytes=3-')
    return response('def', 206, 'bytes 3-5/6')
  })
  assert.equal(attempt, 2)
  assert.equal(readFileSync(target, 'utf8'), 'abcdef')
})

test('overwrites partial bytes when the server responds with a full archive', async () => {
  const target = path.join(root, 'full.tar')
  writeFileSync(`${target}.partial`, 'bad')
  await downloadArchive(url, target, 6, new AbortController().signal, () => {}, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get('Range'), 'bytes=3-')
    return response('abcdef')
  })
  assert.equal(readFileSync(target, 'utf8'), 'abcdef')
})

test('discards a mismatched Content-Range and retries without Range', async () => {
  const target = path.join(root, 'mismatch.tar')
  writeFileSync(`${target}.partial`, 'bad')
  const ranges: (string | null)[] = []
  await downloadArchive(url, target, 6, new AbortController().signal, () => {}, async (_url, init) => {
    const range = new Headers(init?.headers).get('Range')
    ranges.push(range)
    return range ? response('def', 206, 'bytes 2-4/6') : response('abcdef')
  })
  assert.deepEqual(ranges, ['bytes=3-', null])
  assert.equal(readFileSync(target, 'utf8'), 'abcdef')
})
