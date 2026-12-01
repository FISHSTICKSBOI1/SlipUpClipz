'use strict'

const { createHmac } = require('node:crypto')
const { performance } = require('node:perf_hooks')

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const routes = [
  ['GET', /^\/cloud-ai\/balance$/, 'balance'],
  ['GET|POST', /^\/cloud-ai\/capacity$/, 'capacity'],
  ['POST', /^\/cloud-ai\/consents$/, 'consent.record'],
  ['DELETE', /^\/cloud-ai\/consents\/[^/]+$/, 'consent.revoke'],
  ['POST', /^\/cloud-ai\/references$/, 'reference.grant'],
  ['POST', /^\/cloud-ai\/references\/[^/]+$/, 'reference.stage'],
  ['DELETE', /^\/cloud-ai\/references\/[^/]+$/, 'reference.release'],
  ['POST', /^\/cloud-ai\/jobs$/, 'job.create'],
  ['GET', /^\/cloud-ai\/jobs$/, 'job.lookup'],
  ['GET', /^\/cloud-ai\/jobs\/[^/]+$/, 'job.read'],
  ['DELETE', /^\/cloud-ai\/jobs\/[^/]+$/, 'job.cancel'],
  ['GET', /^\/cloud-ai\/jobs\/[^/]+\/audio$/, 'job.audio'],
  ['DELETE', /^\/cloud-ai\/account\/data$/, 'account.delete'],
]
const routeFor = event => routes.find(([methods, path]) =>
  methods.split('|').includes(event?.httpMethod) && typeof event?.path === 'string' && path.test(event.path))?.[2] ?? 'unknown'
const defaultSink = record => console.info(JSON.stringify(record))

function report(sink, { route, status, errorCode = null, started, key, accountId, jobId }) {
  const accountIdHash = key && typeof accountId === 'string' && uuid.test(accountId)
    ? createHmac('sha256', key).update(accountId).digest('hex') : null
  const record = { route, status, errorCode, durationMs: Math.round(performance.now() - started), accountIdHash,
    jobId: typeof jobId === 'string' && uuid.test(jobId) && jobId !== accountId ? jobId : null }
  emit(sink, record)
}

function emit(sink, record) {
  try { Promise.resolve(sink(record)).catch(() => {}) } catch { /* Telemetry cannot change the request outcome. */ }
}

function reportDeletionOverdue(sink, count) {
  if (Number.isSafeInteger(count) && count > 0) emit(sink, { code: 'deletion_overdue', count })
}

function reportOutboxStuck(sink, consumer, eventId) {
  emit(sink, { code: 'outbox_consumer_stuck', consumer, eventId })
}

module.exports = { routeFor, defaultSink, report, reportDeletionOverdue, reportOutboxStuck }
