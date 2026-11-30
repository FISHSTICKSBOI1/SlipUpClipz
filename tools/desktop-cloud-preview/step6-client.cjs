'use strict'

const { randomUUID } = require('node:crypto')
const { existsSync, openSync, closeSync, writeFileSync, readFileSync, fsyncSync, unlinkSync } = require('node:fs')
const https = require('node:https')
const { join } = require('node:path')
const { CloudDesktopError } = require('../../electron/cloudAiClient.ts')

const keyPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function createStep6Client({ origin, ca, token, profile, reference }) {
  const journal = join(profile, 'step6-pending-key')
  const route = key => '/cloud-ai/step6/' + key
  let cached
  async function request(method, path, data, audio = false) {
    const body = data && JSON.stringify(data)
    return new Promise((resolve, reject) => {
      const fail = () => reject(new CloudDesktopError('cloud_unavailable'))
      const req = https.request(new URL(path, origin), {
        method, ca, rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(6500),
        headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'identity',
          ...(body && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
      }, async res => {
        try {
          const chunks = []
          const max = audio ? 12 * 1024 * 1024 : 8192
          let length = 0
          for await (const chunk of res) {
            length += chunk.length
            if (length > max) { res.destroy(); return fail() }
            chunks.push(chunk)
          }
          const bytes = Buffer.concat(chunks, length)
          const type = res.headers['content-type']
          if (res.statusCode === 200 && audio && type === 'audio/wav') return resolve(Uint8Array.from(bytes).buffer)
          if (type !== 'application/json') return fail()
          const value = JSON.parse(bytes)
          if (res.statusCode !== 200) throw new CloudDesktopError(value.error, res.statusCode)
          resolve(value)
        } catch (error) {
          if (error instanceof CloudDesktopError) reject(error)
          else fail()
        }
      })
      req.on('error', fail)
      req.end(body)
    })
  }
  const knownKey = () => {
    if (!existsSync(journal)) return null
    const key = readFileSync(journal, 'utf8')
    if (!keyPattern.test(key)) throw new CloudDesktopError('cloud_recovery_required')
    return key
  }
  function verifyKey(key) {
    if (!keyPattern.test(key) || knownKey() !== key) throw new CloudDesktopError('cloud_recovery_required')
  }
  function remember(key) {
    const fd = openSync(journal, 'wx', 0o600)
    try { writeFileSync(fd, key); fsyncSync(fd) }
    finally { closeSync(fd) }
  }
  function submit(key, audioWav, text, refText) {
    return request('POST', route(key), { audioWav: Buffer.from(audioWav).toString('base64'), text, refText })
  }
  function download(key) {
    if (cached?.key !== key) {
      cached = { key, result: request('GET', route(key) + '/audio', undefined, true) }
      const attempt = cached
      void attempt.result.catch(() => { if (cached === attempt) cached = undefined })
    }
    return cached.result
  }
  async function status(key) {
    verifyKey(key)
    const job = await request('GET', route(key))
    if (job.status === 'succeeded') void download(key)
    return job
  }
  return {
    capacity: () => request('GET', '/cloud-ai/capacity'),
    balance: () => request('GET', '/cloud-ai/balance'),
    async submit({ audioWav, text, refText }) {
      if (knownKey()) throw new CloudDesktopError('submission_unconfirmed')
      const key = randomUUID()
      remember(key)
      try { return await submit(key, audioWav, text, refText) }
      catch (error) {
        if (error.status && error.status < 500 && error.status !== 408) {
          unlinkSync(journal)
          throw error
        }
        throw new CloudDesktopError('submission_unconfirmed')
      }
    },
    async recover(retryUncertain = false) {
      const key = knownKey()
      if (!key) return { state: 'none' }
      try { return { state: 'job', job: await status(key) } }
      catch (error) {
        if (retryUncertain && error.status === 404) {
          const job = await submit(key, reference, 'The lantern is ready.',
            'The little paper boat sailed across the quiet pond.')
          return { state: 'job', job }
        }
        return { state: 'submission_unconfirmed' }
      }
    },
    status,
    cancel(key) { verifyKey(key); return request('DELETE', route(key)) },
    audio(key) { verifyKey(key); return download(key) },
    async forgetCompleted(key) {
      const job = await status(key)
      if (['queued', 'running'].includes(job.status)) throw new CloudDesktopError('cloud_recovery_required')
      unlinkSync(journal)
      cached = undefined
    },
  }
}

module.exports = { createStep6Client }
