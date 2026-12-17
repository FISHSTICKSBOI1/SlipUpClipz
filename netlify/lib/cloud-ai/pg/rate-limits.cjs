'use strict'

const { CloudError } = require('../domain.cjs')

const WINDOW_MS = 60_000
const DEFAULT_LIMITS = Object.freeze({ maxJobsPerMinute: 10, maxActivePerAccount: 3, maxReferencesPerMinute: 20 })

function rateLimited(retryAfterMs) {
  throw new CloudError('rate_limited', 429, Math.max(1, Math.ceil(retryAfterMs / 1000)))
}

async function checkWindow(c, { owner, at, limit, reference = false }) {
  const table = reference ? 'reference_submissions' : 'account_submissions'
  const { rows: [boundary] } = await c.query(`SELECT submitted_at FROM cloud_ai.${table}
    WHERE account_id=$1 AND submitted_at>$2 ORDER BY submitted_at DESC OFFSET $3 LIMIT 1`,
  [owner, new Date(at - WINDOW_MS), limit - 1])
  if (boundary) rateLimited(boundary.submitted_at.getTime() + WINDOW_MS - at)
}

module.exports = { DEFAULT_LIMITS, WINDOW_MS, checkWindow, rateLimited }
