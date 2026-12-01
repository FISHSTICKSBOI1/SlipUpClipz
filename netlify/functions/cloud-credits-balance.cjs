'use strict'

const { jsonResponse } = require('../lib/commerce.cjs')
const { CreditError, getVerifiedAccount, getCreditBalance } = require('../lib/entitlements/cloud-credits.cjs')

async function getBalance(event, deps = {}) {
  if (event.httpMethod !== 'GET') return jsonResponse(405, { error: 'Method not allowed' })
  try {
    const accountId = await getVerifiedAccount(event, deps)
    return jsonResponse(200, { available: await getCreditBalance(accountId, deps) })
  } catch (error) {
    if (error instanceof CreditError) return jsonResponse(error.statusCode, { error: error.message })
    if (error?.status === 401) return jsonResponse(401, { error: 'entitlements_unauthenticated' })
    return jsonResponse(503, { error: 'entitlements_balance_unavailable' })
  }
}

exports.getBalance = getBalance
exports.handler = (event) => getBalance(event)
