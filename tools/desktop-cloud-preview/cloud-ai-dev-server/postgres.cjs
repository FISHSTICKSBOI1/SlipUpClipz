'use strict'

const { execFileSync, spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { closeSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:net')
const { join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { Client } = require('../../../netlify/lib/cloud-ai/node_modules/pg')
const { migrateProduction } = require('../../../netlify/lib/cloud-ai/pg/migrate.cjs')
const { isLoopback, urlHost } = require('./config.cjs')

const database = 'slipupclipz_cloud_ai'
const sku = 'dev-seed'
const application = 'slipupclipz-local-dev'
const secret = () => randomBytes(24).toString('hex')
const devGrantSource = Object.freeze({
  source: 'dev', vendor: 'dev', acceptsId: id => /^dev:seed_[a-f0-9]{48}$/.test(id),
})

async function withClient(config, work) {
  const client = new Client({ ...config, ssl: false, connectionTimeoutMillis: 3000 })
  client.on('error', () => {})
  try { await client.connect(); return await work(client) }
  finally { await client.end() }
}

async function openPostgres({ root, bin, host, credits, signal }) {
  if (!isLoopback(host)) throw new Error('numeric_loopback_required')
  const binary = name => join(resolve(bin), name + (process.platform === 'win32' ? '.exe' : ''))
  // libpq helpers must never use ambient service files or connection parameters.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PG/i.test(name)))
  const run = (name, args) => execFileSync(binary(name), args,
    { env: childEnv, windowsHide: true, timeout: 30_000, stdio: 'pipe' })
  if (!/PostgreSQL\) 17\./.test(run('postgres', ['--version']).toString())) throw new Error('postgres17_bin_required')
  const data = join(root, 'pgdata')
  const passwordPath = join(root, 'bootstrap-password')
  const bootstrapSecret = secret(), appSecret = secret(), migrationSecret = secret()
  const mediaKey = randomBytes(32)
  writeFileSync(passwordPath, bootstrapSecret + '\n', { mode: 0o600, flag: 'wx' })
  try {
    run('initdb', ['-A', 'scram-sha-256', '-U', 'cloud_dev_bootstrap', '--pwfile', passwordPath, '-D', data])
  } finally { unlinkSync(passwordPath) }
  signal?.throwIfAborted()
  const probe = createServer()
  probe.listen({ host, port: 0, exclusive: true })
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((done, reject) => probe.close(error => error ? reject(error) : done()))
  const log = openSync(join(root, 'postgres.log'), 'wx', 0o600)
  let child
  try {
    child = spawn(binary('postgres'), ['-D', data, '-h', host, '-p', String(port), '-c', 'unix_socket_directories='],
      { env: childEnv, stdio: ['ignore', log, log], windowsHide: true })
  } finally { closeSync(log) }
  const exited = new Promise(done => child.once('close', done))
  let closing
  function close() {
    return closing ??= (async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']) }
        catch { child.kill(); await exited; throw new Error('postgres_shutdown_failed') }
      }
      await exited
    })()
  }
  try {
    await once(child, 'spawn')
    let ready = false
    for (let i = 0; i < 100 && child.exitCode === null && !ready; i++) {
      signal?.throwIfAborted()
      try { run('pg_isready', ['-h', host, '-p', String(port)]); ready = true }
      catch { await delay(50, undefined, { signal }) }
    }
    if (!ready) throw new Error('postgres_start_failed')
    const bootstrap = { host, port, user: 'cloud_dev_bootstrap', password: bootstrapSecret }
    await withClient({ ...bootstrap, database: 'postgres' }, async client => {
      const { rows: [{ data_directory: runningData }] } = await client.query('SHOW data_directory')
      if (realpathSync(runningData) !== realpathSync(data)) throw new Error('wrong_disposable_cluster')
      await client.query('CREATE DATABASE slipupclipz_cloud_ai')
    })
    await withClient({ ...bootstrap, database }, async client => {
      await client.query(readFileSync(join(__dirname, '../../../db/cloud-ai/production-bootstrap.sql'), 'utf8'))
      // Credentials are generated hex strings for this cluster and never logged.
      await client.query(`ALTER ROLE cloud_ai_app PASSWORD '${appSecret}';
        ALTER ROLE cloud_ai_migrator PASSWORD '${migrationSecret}';`)
    })
    const env = {
      CLOUD_AI_DATABASE_URL: `postgresql://cloud_ai_app:${appSecret}@${urlHost(host)}:${port}/${database}`,
      CLOUD_AI_MIGRATION_DATABASE_URL: `postgresql://cloud_ai_migrator:${migrationSecret}@${urlHost(host)}:${port}/${database}`,
      CLOUD_AI_DB_TLS: 'loopback-only',
    }
    signal?.throwIfAborted()
    await migrateProduction({ env })
    await withClient({ host, port, user: 'cloud_ai_migrator', password: migrationSecret, database }, async client => {
      // Extend only the freshly created disposable cluster. Production keeps its original vendor constraint.
      await client.query(`ALTER TABLE cloud_ai.catalog_skus DROP CONSTRAINT catalog_skus_vendor_check,
        ADD CHECK (vendor IN ('stripe','microsoft-store') OR (vendor='dev' AND environment='test'))`)
      await client.query(`INSERT INTO cloud_ai.catalog_skus(vendor,environment,application_id,vendor_product_id,currency,
        amount_minor,credits,active) VALUES('dev','test',$1,$2,'USD',0,$3,true)`, [application, sku, credits])
    })
    const readGrantSource = grantId => withClient({ host, port, user: 'cloud_ai_app', password: appSecret, database },
      async client => (await client.query('SELECT vendor FROM cloud_ai.purchase_events WHERE purchase_event_id=$1',
        [grantId])).rows[0]?.vendor)
    return { env, mediaKey, close, readGrantSource }
  } catch (error) {
    mediaKey.fill(0)
    await close()
    throw error
  }
}

function devCreditIntake() {
  return {
    resolveSku: ({ source, sku: productId, purchaseEventId }) =>
      source === devGrantSource.source && productId === sku && devGrantSource.acceptsId(purchaseEventId)
        ? { vendor: devGrantSource.vendor, environment: 'test', applicationId: application, productId,
          quantity: 1, currency: 'USD', amountMinor: 0 } : null,
    resolveReversal: () => null,
  }
}

function grantDevCredits(repository, { source, accountId, credits }) {
  if (source !== 'dev') throw new Error('dev_credit_source_required')
  return repository.grantCredits({ source, purchaseEventId: 'dev:seed_' + secret(),
    accountId, sku, credits, occurredAt: Date.now() })
}

module.exports = { openPostgres, devCreditIntake, devGrantSource, grantDevCredits }
