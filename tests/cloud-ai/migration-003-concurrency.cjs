'use strict'

// Run only against a fresh, separately initialized and disposable cluster.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync, realpathSync } = require('node:fs')
const { resolve, basename } = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const { Client } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { migrationFiles } = require('../../netlify/lib/cloud-ai/pg/migrate.cjs')

const [port, directory] = process.argv.slice(2)
assert.match(basename(directory), /^slipupclipz-003-test-[0-9a-f]{32}$/)
assert.ok(Number(port) >= 49152 && Number(port) <= 65535)
const options = { host: '127.0.0.1', port: Number(port), database: 'postgres',
  user: 'scratch_admin', ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 8000 }
const clients = [new Client(options), new Client(options), new Client(options)]
const [admin, first, second] = clients
const sql = readFileSync(resolve(__dirname, '../../db/cloud-ai/reference-migrations/003_private_references.sql'), 'utf8')
const history = [...migrationFiles(), { version: '003_private_references.sql', sql,
  checksum: createHash('sha256').update(sql).digest('hex') }]

async function apply(file) {
  const { rows } = await admin.query('SELECT checksum FROM cloud_ai.schema_migrations WHERE version=$1', [file.version])
  if (rows.length) {
    assert.equal(rows[0].checksum, file.checksum, 'migration history checksum mismatch')
    return false
  }
  await admin.query(file.sql)
  await admin.query('INSERT INTO cloud_ai.schema_migrations(version,checksum) VALUES ($1,$2)', [file.version, file.checksum])
  return true
}

const token = suffix => '10000000-0000-4000-8000-' + String(suffix).padStart(12, '0')
const finish = (client, suffix) => client.query(
  'SELECT cloud_ai.finish_reference_upload($1,$2,$3,48044,1000) AS ok',
  ['ref-' + suffix, 'owner', token(suffix)]).then(result => result.rows[0].ok)

async function supply(suffix, seconds) {
  await admin.query(`INSERT INTO cloud_ai.consents VALUES ($1,'owner',repeat('a',64),'voice-cloning',
    'verified','synthetic',clock_timestamp()+interval '2 minutes')`, ['consent-' + suffix])
  await admin.query("INSERT INTO cloud_ai.reference_consent_scopes VALUES ($1,repeat('b',64))", ['consent-' + suffix])
  await admin.query(`INSERT INTO cloud_ai.reference_uploads
    (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at)
    SELECT $1,'owner',$2,repeat('a',64),repeat('b',64),$3,due,due
    FROM (SELECT clock_timestamp()+$4::int*interval '1 second' AS due) clock`,
  ['ref-' + suffix, 'consent-' + suffix, token(suffix), seconds])
  await admin.query("UPDATE cloud_ai.reference_uploads SET state='writing' WHERE reference_id=$1", ['ref-' + suffix])
}

async function blocked() {
  for (let i = 0; i < 100; i++) {
    const { rows } = await admin.query('SELECT cardinality(pg_blocking_pids($1)) AS count', [second.processID])
    if (rows[0].count > 0) return
    await pause(20)
  }
  assert.fail('Second session did not reach the lock')
}

async function main() {
  await Promise.all(clients.map(client => client.connect()))
  for (const client of clients) {
    const { rows: [identity] } = await client.query(`SELECT current_setting('data_directory') AS path,
      current_user AS role, inet_server_port() AS port, host(inet_server_addr()) AS host`)
    assert.equal(realpathSync(identity.path), realpathSync(directory))
    assert.equal(identity.role, 'scratch_admin')
    assert.equal(identity.host, '127.0.0.1')
    assert.equal(identity.port, Number(port))
  }
  assert.equal((await admin.query("SELECT to_regnamespace('cloud_ai') AS schema")).rows[0].schema, null)
  await admin.query(`BEGIN; CREATE ROLE cloud_ai_migrator; CREATE ROLE cloud_ai_app;
    CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator;
    GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app; SET ROLE cloud_ai_migrator;
    CREATE TABLE cloud_ai.schema_migrations(version text PRIMARY KEY, checksum text NOT NULL)`)
  for (const file of history.slice(0, 2)) assert.equal(await apply(file), true)
  await admin.query("INSERT INTO cloud_ai.accounts(account_id,balance) VALUES ('owner',5)")
  await admin.query('SAVEPOINT before_003')
  assert.equal(await apply(history[2]), true)
  await admin.query('ROLLBACK TO before_003')
  assert.equal((await admin.query("SELECT to_regclass('cloud_ai.reference_uploads') AS table")).rows[0].table, null)
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM cloud_ai.schema_migrations')).rows[0].n, 2)
  assert.equal(await apply(history[2]), true)
  for (const file of history) assert.equal(await apply(file), false)
  await assert.rejects(apply({ ...history[2], checksum: '0'.repeat(64) }), /checksum mismatch/)
  assert.equal((await admin.query("SELECT balance FROM cloud_ai.accounts WHERE account_id='owner'")).rows[0].balance, '5')
  await admin.query('COMMIT')
  await first.query('SET ROLE cloud_ai_app')
  await second.query('SET ROLE cloud_ai_app')

  await supply(1, 60)
  await first.query('BEGIN')
  assert.equal(await finish(first, 1), true)
  let pending = finish(second, 1)
  await blocked()
  await first.query('COMMIT')
  assert.equal(await pending, false)
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM cloud_ai.media_references WHERE reference_id='ref-1'")).rows[0].n, 1)

  await supply(2, 60)
  await admin.query("BEGIN; UPDATE cloud_ai.consents SET status='revoked' WHERE consent_id='consent-2'")
  pending = finish(second, 2)
  await blocked()
  await admin.query('COMMIT')
  assert.equal(await pending, false)

  await supply(3, 3)
  await admin.query("BEGIN; SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id='ref-3' FOR UPDATE")
  pending = finish(second, 3)
  await blocked()
  await admin.query("SELECT pg_sleep(GREATEST(0, EXTRACT(epoch FROM ((SELECT expires_at FROM cloud_ai.reference_uploads WHERE reference_id='ref-3')-clock_timestamp()))))")
  await admin.query('COMMIT')
  assert.equal(await pending, false)
  console.log('Passed migration history, checksum mismatch, rollback, replay, balance preservation, concurrent finalization, revocation, and expiry behind a lock')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
  .finally(() => Promise.allSettled(clients.map(client => client.end())))
