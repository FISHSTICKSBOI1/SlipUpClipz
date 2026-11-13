'use strict'

// Loaded only by the separate localhost Vite preview and offline tests.
const { createCloudHandler } = require('../../netlify/lib/cloud-ai/http.cjs')
const { fixture, completedExecution } = require('./fixtures.cjs')

async function createDesktopPreview(sample, schedule = run => setTimeout(run, 900)) {
  const f = await fixture()
  await f.purchase()
  f.provider.generate = async request => completedExecution(request, sample)
  const handle = createCloudHandler({ service: f.service, enabled: true })
  const jobs = new Map()
  let sequence = 0
  let submitting = false
  return async (method, path) => {
    const event = { httpMethod: method, path, headers: { authorization: 'Bearer alice-token' } }
    if (path === '/cloud-ai/jobs' && method === 'POST') {
      if (submitting || jobs.size >= 30) return { statusCode: 409, body: '{}' }
      submitting = true
      try {
        // The browser cannot submit user audio, consent, text or credit amounts.
        event.body = JSON.stringify(await f.request(String(++sequence)))
        const response = await handle(event)
        if (response.statusCode === 200) {
          const { id } = JSON.parse(response.body)
          const timer = schedule(() => f.service.runJob(id).catch(() => {}))
          jobs.set(id, timer)
        } else {
          f.references.delete(`alice-reference-${sequence}`)
          await f.repository.transaction(state => state.consents.delete(`alice-consent-${sequence}`))
        }
        return response
      } finally { submitting = false }
    }
    const match = /^\/cloud-ai\/jobs\/([a-zA-Z0-9_-]{1,100})(\/audio)?$/.exec(path)
    if (match && method === 'DELETE' && !match[2]) clearTimeout(jobs.get(match[1]))
    return handle(event)
  }
}

module.exports = { createDesktopPreview }
