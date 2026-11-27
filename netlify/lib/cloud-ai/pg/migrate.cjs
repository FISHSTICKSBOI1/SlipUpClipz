'use strict'
const { readFileSync, readdirSync } = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Client } = require('../node_modules/pg')
const { loadMigrationDatabaseConfig } = require('../database-config.cjs')
const directory = path.resolve(__dirname, '../../../../db/cloud-ai/migrations')
function readMigration(version, file) {
  const sql = readFileSync(file, 'utf8')
  if (/\b(?:DROP|TRUNCATE)\b/i.test(sql)) throw new Error('unsafe_migration')
  return { version, sql, checksum: createHash('sha256').update(sql).digest('hex') }
}

function migrationFiles() {
  const entries=readdirSync(directory).filter(n => /^\d{3}_[a-z_]+\.sql$/.test(n)).map(version=>({version,file:path.join(directory,version)}))
  entries.push({version:'002_controller.sql',file:path.resolve(directory,'../controller-migrations/002_controller.sql')})
  return entries.sort((a,b)=>a.version.localeCompare(b.version)).map(({version,file}) => readMigration(version, file))
}

// Explicit isolated-pilot manifest. The default migrator never applies it.
function pilotMigrationFiles() {
  return [
    'migrations/001_cloud_ai.sql',
    'controller-migrations/002_controller.sql',
    'reference-migrations/003_private_references.sql',
    'host-migrations/004_worker_generations.sql',
    'shared-gpu-migrations/005_shared_gpu.sql',
    'shared-gpu-migrations/006_shared_gpu_controller_grants.sql',
    'shared-gpu-migrations/007_pilot_service_grants.sql',
    'shared-gpu-migrations/008_pilot_enrollment_permits.sql',
    'shared-gpu-migrations/009_synthetic_pilot_receipts.sql',
    'shared-gpu-migrations/010_pilot_enrollment_attestations.sql',
    'shared-gpu-migrations/011_pilot_enrollment_hardening.sql',
    'shared-gpu-migrations/012_pilot_running_anchor.sql',
  ].map(file => readMigration(file, path.resolve(directory, '..', file)))
}
async function assertLocal(client, config, role) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host) || config.database !== 'slipupclipz_cloud_ai' || config.user !== role) throw new Error('wrong_local_target')
  const { rows } = await client.query(`SELECT current_database()='slipupclipz_cloud_ai' AND current_user=$1
    AND session_user=$1 AND inet_server_addr() IN ('127.0.0.1'::inet,'::1'::inet)
    AND n.nspowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='cloud_ai_migrator') AS safe
    FROM pg_catalog.pg_namespace n WHERE n.nspname='cloud_ai'`, [role])
  if (rows.length !== 1 || rows[0].safe !== true) throw new Error('wrong_local_target')
}
async function migrate() {
  const config = loadMigrationDatabaseConfig(), client = new Client(config)
  client.on('error', () => {})
  const files = migrationFiles(), applied = []
  try {
    await client.connect()
    await assertLocal(client, config, 'cloud_ai_migrator')
    await client.query('BEGIN')
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(724192, 2)')
    const { rows } = await client.query(`SELECT c.relname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='cloud_ai'`)
    if (!rows.some(r => r.relname === 'schema_migrations')) {
      const extra = await client.query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cloud_ai')
        OR EXISTS(SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='cloud_ai') AS unexpected`)
      if (rows.length || extra.rows[0].unexpected) throw new Error('unexpected_schema_objects')
      await client.query(`CREATE TABLE cloud_ai.schema_migrations(version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await client.query('REVOKE ALL ON cloud_ai.schema_migrations FROM PUBLIC, cloud_ai_app')
    }
    const history = (await client.query('SELECT version,checksum FROM cloud_ai.schema_migrations ORDER BY version')).rows
    if (history.some((h, i) => files[i]?.version !== h.version || files[i]?.checksum !== h.checksum)) throw new Error('migration_history_mismatch')
    // This runner accepts only the reviewed initial migration on an empty schema.
    // Future migrations require an explicit new preflight/data review.
    if (history.length && files.length !== history.length) throw new Error('additional_migration_requires_review')
    for (const file of files.slice(history.length).filter(f=>f.version==='001_cloud_ai.sql')) {
      await client.query(file.sql)
      await client.query('INSERT INTO cloud_ai.schema_migrations(version,checksum) VALUES($1,$2)', [file.version, file.checksum])
      applied.push(file.version)
    }
    await client.query('COMMIT')
    return applied
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    const allowed = ['wrong_local_target','unexpected_schema_objects','migration_history_mismatch','additional_migration_requires_review']
    throw new Error(allowed.includes(error.message) ? error.message : 'migration_failed')
  } finally { await client.end().catch(() => {}) }
}
module.exports = { migrate, migrationFiles, pilotMigrationFiles, assertLocal }
