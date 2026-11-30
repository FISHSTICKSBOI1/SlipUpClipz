'use strict'

const { Client } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { realpathSync, readFileSync, writeFileSync, rmSync } = require('node:fs')
const { dirname, basename, join } = require('node:path')
const { recoverStep6Receipt } = require('../../netlify/lib/cloud-ai/provider/step5-job.cjs')

const descriptor = directory => join(directory, 'receipt-recovery.json')

function enableReceiptRecovery(directory, { port, password }, data) {
  writeFileSync(descriptor(directory), JSON.stringify({ port, password, data }), { mode: 0o600, flag: 'wx' })
  return () => rmSync(descriptor(directory), { force: true })
}

async function recoverReceipt(directory) {
  const root = realpathSync(dirname(directory))
  const data = JSON.parse(readFileSync(descriptor(directory), 'utf8'))
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535 ||
      !/^[a-f0-9]{64}$/.test(data.password) || typeof data.data !== 'string') throw Error('step6 recovery descriptor')
  const cluster = realpathSync(data.data)
  if (dirname(dirname(cluster)) !== root || basename(cluster) !== 'data' ||
      !basename(dirname(cluster)).startsWith('step4-pg-')) throw Error('step6 recovery cluster')
  const connection = new Client({ host: '127.0.0.1', port: data.port, password: data.password,
    user: 'cloud_ai_app', database: 'slipupclipz_cloud_ai', ssl: false, connectionTimeoutMillis: 1000,
    query_timeout: 5000, options: '-c search_path=pg_catalog -c default_transaction_read_only=on' })
  try {
    await connection.connect()
    const { rows: [identity] } = await connection.query(`SELECT current_database() AS db, current_user AS actor,
      current_setting('server_version_num')::integer / 10000 AS major, inet_server_port() AS port`)
    if (identity.db !== 'slipupclipz_cloud_ai' || identity.actor !== 'cloud_ai_app' || identity.major !== 17 ||
        identity.port !== data.port) throw Error('step6 recovery connection')
    return await recoverStep6Receipt(directory, async id => {
      const { rows: [state] } = await connection.query(`SELECT j.status,l.kind,e.execution_id,e.completion_evidence
        FROM cloud_ai.jobs j LEFT JOIN cloud_ai.ledger_entries l ON l.job_id=j.job_id AND l.entry_id='settle:'||j.job_id::text
        LEFT JOIN cloud_ai.job_executions e ON e.job_id=j.job_id WHERE j.job_id=$1`, [id])
      return state
    })
  } finally { await connection.end() }
}

module.exports = { enableReceiptRecovery, recoverReceipt }
