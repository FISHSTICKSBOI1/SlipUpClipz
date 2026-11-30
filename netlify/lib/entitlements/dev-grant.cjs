'use strict'

const { randomUUID } = require('node:crypto')

function isLoopbackDatabaseUrl(value) {
  if (typeof value !== 'string' || !/^postgres(?:ql)?:\/\//i.test(value) || /[\s\x00-\x1f\x7f]/.test(value)) {
    return false
  }
  try {
    decodeURI(value)
    const url = new URL(value)
    // PostgreSQL connection options can override the host in the authority.
    const routingOptions = ['host', 'hostaddr', 'service', 'servicefile']
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase()) && !url.hash
      && ![...url.searchParams.keys()].some((key) => routingOptions.includes(key.toLowerCase()))
  } catch {
    return false
  }
}

// Inject the dev adapter bound to this DATABASE_URL and supporting source 'dev'.
async function grantDevCredits({ accountId, sku }, { grantCredits, config, env = process.env }) {
  if (!['development', 'test'].includes(env?.NODE_ENV)
    || !['dev', 'deploy-preview', 'branch-deploy'].includes(env?.CONTEXT)
    || env?.CLOUD_AI_ENABLED !== 'false'
    || !isLoopbackDatabaseUrl(env?.DATABASE_URL)) {
    throw Error('entitlements_dev_grant_disabled')
  }

  const skuCredits = config?.skuCredits
  const credits = typeof sku === 'string' && sku && skuCredits && Object.hasOwn(skuCredits, sku)
    ? skuCredits[sku] : undefined
  if (!Number.isSafeInteger(credits) || credits <= 0) throw Error('entitlements_dev_grant_invalid_sku')
  if (typeof accountId !== 'string' || !accountId.trim()) throw Error('entitlements_dev_grant_invalid_account')

  return grantCredits({
    purchaseEventId: `dev:${randomUUID()}`,
    source: 'dev',
    accountId,
    sku,
    credits,
    occurredAt: new Date().toISOString(),
  })
}

module.exports = { grantDevCredits }
