'use strict'
const { createHash } = require('node:crypto')

// One scheduler turn. Joining an already queued batch adds no timer window.
// The provider receives a distinct signal and immutable identity for each job.
function batchDispatch(provider, lifecycle, dispatch) {
  let pending = []
  async function flush() {
    const work = pending
    pending = null
    const aborted = ({ request }) => request.signal.aborted
    try {
      if (!await lifecycle.permitsDispatch(dispatch)) throw Error('worker_unavailable')
      const live = work.filter(item => !aborted(item))
      for (const item of work) if (aborted(item)) item.reject(Error('generation_stopped'))
      if (!live.length) return
      const submitted = new Map(live.map(item => [item.request.jobId, item.request]))
      if (submitted.size !== live.length) throw Error('batch_request_identity')
      const results = await provider.generateBatch({ leaseId: dispatch.leaseId,
        requests: live.map(item => item.request) })
      if (!Array.isArray(results) || results.length !== live.length) throw Error('batch_result_count')
      const byJob = new Map()
      for (const result of results) {
        const request = submitted.get(result?.jobId)
        if (!request || byJob.has(result.jobId) || result.executionId !== request.executionId ||
          result.referenceSha256 !== request.referenceSha256 ||
          result.completion?.executionId !== request.executionId ||
          (!['succeeded', 'failed', 'cancelled'].includes(result.status))) throw Error('batch_result_identity')
        if (result.status === 'succeeded') {
          if (!(result.wav instanceof Uint8Array) || result.wav.byteLength > 12 * 1024 * 1024 ||
            createHash('sha256').update(result.wav).digest('hex') !== result.outputSha256) throw Error('batch_result_hash')
        } else if (result.wav !== null || result.outputSha256 !== undefined) throw Error('batch_result_identity')
        byJob.set(result.jobId, result)
      }
      for (const item of live) item.resolve(byJob.get(item.request.jobId))
    } catch (error) {
      for (const item of work) item.reject(error)
    }
  }
  return request => new Promise((resolve, reject) => {
    if (!pending) return reject(Error('batch_closed'))
    pending.push({ request, resolve, reject })
    if (pending.length === 1) queueMicrotask(flush)
  })
}

module.exports = { batchDispatch }
