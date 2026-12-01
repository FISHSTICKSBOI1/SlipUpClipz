'use strict'
const { readFileSync, readdirSync } = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Client } = require('pg')
const { loadMigrationDatabaseConfig, loadProductionDatabaseConfig } = require('../database-config.cjs')
const directory = path.resolve(__dirname, '../../../../db/cloud-ai/migrations')
function readMigration(version, file) {
  const bytes = readFileSync(file)
  const sql = bytes.toString('utf8')
  if (/\b(?:DROP(?! NOT NULL\b)|TRUNCATE|DELETE\s+FROM)\b/i.test(sql)) throw new Error('unsafe_migration')
  return { version, sql, checksum: createHash('sha256').update(bytes).digest('hex') }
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

// Append-only manifest of reviewed SQL bytes. Pilot-only migrations use a separate history.
const productionManifest = [
  ['migrations/001_cloud_ai.sql', '1591bde662d722a105ba5308f80fc859605776fa55035bad29d3a3d782860abb'],
  ['reference-migrations/003_private_references.sql', '8bb72bd2292dca42d345ae2991741878664eb69baf18e782ab382b529bd7fe01'],
  ['shared-gpu-migrations/005_shared_gpu.sql', 'f2509646736f603390a3557c72cf00aa8fe8cce308e0128283296d2bfe872ad4'],
  ['shared-gpu-migrations/006_shared_gpu_controller_grants.sql', '5e427e669cbef020e233dd39f2eb0b4e554c438eda0a39ad77a437ed3a4ca22a'],
  ['production-migrations/013_contract_v12.sql', '918834c18c528ef8ae6ceb92ada02a209efcd32f60f74de36016c90e29750bf1'],
  [path.join(__dirname, 'migrations/014_private_media.sql'), '3ea58735b38639728c212bd98080f01911ed8427190c3d8864f3aaecdfed4a56'],
  ['production-migrations/015_consent_contract.sql', 'cdf171e0b918ab414c91cb94db7a3062cdbe57718ec64837d2beae0558d4a064'],
  ['production-migrations/016_api_hardening.sql', 'b7a5e4e756773bcc7db21eb24c7accf4490a5de236e86b5d2c81963931210e84'],
  ['production-migrations/017_outbox_pull.sql', 'a545ab28937b0614b21c196e4456bce6f2cd95dd6a796f34a989f4a6dba0ce7d'],
  ['production-migrations/018_outbox_receipts.sql', '2ff3631b2c2e29a36f6d22c07cf8d96f52624d81ccd520d0c16bd82ed6d116e5'],
  ['production-migrations/019_outbox_consumer_failures.sql', 'd4a1df520cca8428aa3504f715e2107932576a7767990a2fc4be4394c6c79e6b'],
  ['production-migrations/020_purchase_reversal_cap.sql', '20614537086d5e447aea86c962cf9a0e906309d8e91a52cde6084b81ee8b6893'],
]
function productionMigrationFiles() {
  let previous = 0
  return productionManifest.map(([file, checksum]) => {
    const version = path.basename(file)
    const order = Number(/^([0-9]+)_/.exec(version)?.[1])
    if (!Number.isSafeInteger(order) || order <= previous) throw new Error('migration_manifest_order')
    previous = order
    const migration = readMigration(version, path.resolve(directory, '..', file))
    if (migration.checksum !== checksum) throw new Error('migration_manifest_drift')
    return migration
  })
}
async function assertLocal(client, config, role) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.host) || config.database !== 'slipupclipz_cloud_ai' || config.user !== role) throw new Error('wrong_local_target')
  const { rows } = await client.query(`SELECT current_database()='slipupclipz_cloud_ai' AND current_user=$1
    AND session_user=$1 AND inet_server_addr() IN ('127.0.0.1'::inet,'::1'::inet)
    AND n.nspowner=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname='cloud_ai_migrator') AS safe
    FROM pg_catalog.pg_namespace n WHERE n.nspname='cloud_ai'`, [role])
  if (rows.length !== 1 || rows[0].safe !== true) throw new Error('wrong_local_target')
}
async function assertProduction(client) {
  const {rows: [identity]} = await client.query(`SELECT
    current_database()='slipupclipz_cloud_ai' AND current_user='cloud_ai_migrator'
    AND session_user=current_user AND current_setting('server_version_num')::integer>=170000
    AND EXISTS(SELECT FROM pg_catalog.pg_namespace
      WHERE nspname='cloud_ai' AND nspowner=current_user::regrole)
    AND NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='cloud_ai' AND c.relowner<>current_user::regrole)
    AND NOT EXISTS(SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='cloud_ai' AND p.proowner<>current_user::regrole)
    AND NOT EXISTS(SELECT FROM pg_catalog.pg_database WHERE datname=current_database()
      AND datdba IN (SELECT oid FROM pg_catalog.pg_roles WHERE rolname IN
        ('cloud_ai_migrator','cloud_ai_app','cloud_ai_gpu_controller')))
    AND (SELECT count(*)=3 AND bool_and(
      NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND r.rolcanlogin AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
      AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_namespace n
        WHERE (r.rolname<>'cloud_ai_migrator' OR n.nspname<>'cloud_ai') AND has_schema_privilege(r.oid,n.oid,'CREATE'))
    ) FROM pg_catalog.pg_roles r WHERE r.rolname IN ('cloud_ai_migrator','cloud_ai_app','cloud_ai_gpu_controller'))
    AND has_schema_privilege('cloud_ai_app','cloud_ai','USAGE') AS safe`)
  if (identity?.safe !== true) throw new Error('wrong_production_target')
}

async function runMigrations({config, files, production=false, plan=false}) {
  const client = new Client(config)
  client.on('error', () => {})
  try {
    await client.connect()
    if (!production) await assertLocal(client, config, 'cloud_ai_migrator')
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${plan ? 'READ ONLY' : 'READ WRITE'}`)
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(724192, 2)')
    if (production) await assertProduction(client)
    const { rows } = await client.query(`SELECT c.relname FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='cloud_ai'`)
    const hasHistory = rows.some(r => r.relname === 'schema_migrations')
    if (!hasHistory) {
      const extra = await client.query(`SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='cloud_ai')
        OR EXISTS(SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='cloud_ai') AS unexpected`)
      if (rows.length || extra.rows[0].unexpected) throw new Error('unexpected_schema_objects')
    }
    const history = hasHistory
      ? (await client.query('SELECT version,checksum FROM cloud_ai.schema_migrations ORDER BY version COLLATE "C"')).rows : []
    if ((hasHistory && !history.length) || history.some((h, i) =>
      files[i]?.version !== h.version || files[i]?.checksum !== h.checksum)) throw new Error('migration_history_mismatch')
    const pending = files.slice(history.length)
    if (plan) {
      await client.query('COMMIT')
      return { applied: history.map(h => h.version), pending: pending.map(f => f.version) }
    }
    if (!hasHistory) {
      await client.query(`CREATE TABLE cloud_ai.schema_migrations(version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await client.query('REVOKE ALL ON cloud_ai.schema_migrations FROM PUBLIC, cloud_ai_app')
    }
    for (const file of pending) {
      await client.query(file.sql)
      await client.query('INSERT INTO cloud_ai.schema_migrations(version,checksum) VALUES($1,$2)', [file.version, file.checksum])
    }
    await client.query('COMMIT')
    return pending.map(f => f.version)
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    if (error.code === '55P03') throw new Error('migration_lock_timeout')
    const allowed = ['wrong_local_target','wrong_production_target','unexpected_schema_objects','migration_history_mismatch']
    throw new Error(allowed.includes(error.message) ? error.message : 'migration_failed')
  } finally { await client.end().catch(() => {}) }
}

const migrate = () => runMigrations({ config: loadMigrationDatabaseConfig(),
  files: migrationFiles().filter(f => f.version === '001_cloud_ai.sql') })
function migrateProduction({plan=false, env=process.env}={}) {
  return runMigrations({config:loadProductionDatabaseConfig('migration', {env}),
    files:productionMigrationFiles(), production:true, plan})
}
if (require.main === module) {
  const [mode, extra] = process.argv.slice(2)
  if (extra !== undefined || !['--plan', '--apply'].includes(mode)) {
    process.stderr.write('Usage: node migrate.cjs --plan|--apply\n')
    process.exitCode = 1
  } else Promise.resolve().then(() => migrateProduction({plan:mode === '--plan'})).then(result => {
    process.stdout.write(JSON.stringify(result) + '\n')
  }).catch(error => {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  })
}
module.exports = { migrate, migrateProduction, migrationFiles, productionMigrationFiles, pilotMigrationFiles, assertLocal }
