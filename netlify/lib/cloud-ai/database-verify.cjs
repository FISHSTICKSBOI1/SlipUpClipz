'use strict'

const { loadMigrationDatabaseConfig, loadRuntimeDatabaseConfig } = require('./database-config.cjs')

// Fixed SELECT-only catalog inspection. No caller SQL, SET, transactions, DDL or DML.
// Global defaults and per-schema defaults are additive; both must be considered.
const QUERY = `SELECT
  current_user = $1 AND session_user = $1 AS role_identity,
  pg_catalog.current_database() = 'slipupclipz_cloud_ai' AS database_identity,
  current_schema = 'pg_catalog' AND pg_catalog.current_setting('search_path') = 'pg_catalog' AS controlled_search_path,
  pg_catalog.current_setting('transaction_read_only') = 'on' AS read_only_session,
  r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS restricted_role,
  NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles other
    WHERE other.oid <> r.oid AND pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')) AS no_role_memberships,
  n.nspowner = owner_role.oid AS schema_owner,
  pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE') AS schema_usage,
  pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE') = ($1 = 'cloud_ai_migrator') AS schema_create_expected,
  NOT pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CREATE') AS no_database_create,
  pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CONNECT') AS database_connect,
  (SELECT setting = '10000' AND unit = 'ms' FROM pg_catalog.pg_settings WHERE name = 'statement_timeout') AS statement_timeout,
  (SELECT setting = '3000' AND unit = 'ms' FROM pg_catalog.pg_settings WHERE name = 'lock_timeout') AS lock_timeout,
  (SELECT setting = '10000' AND unit = 'ms' FROM pg_catalog.pg_settings WHERE name = 'idle_in_transaction_session_timeout') AS idle_transaction_timeout,
  NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
    WHERE d.defaclrole = owner_role.oid AND d.defaclnamespace IN (0, n.oid)
      AND d.defaclobjtype = 'r' AND acl.grantee = app_role.oid)
    AND pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.ledger_entries'),'SELECT')
    AND pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.ledger_entries'),'INSERT')
    AND NOT pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.ledger_entries'),'UPDATE,DELETE,TRUNCATE')
    AND NOT pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.consents'),'INSERT,UPDATE,DELETE,TRUNCATE')
    AND NOT pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.catalog_skus'),'INSERT,UPDATE,DELETE,TRUNCATE')
    AND NOT pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.cloud_capacity'),'INSERT,UPDATE,DELETE,TRUNCATE')
    AND NOT pg_catalog.has_table_privilege(app_role.oid,pg_catalog.to_regclass('cloud_ai.schema_migrations'),'INSERT,UPDATE,DELETE,TRUNCATE')
    AS restricted_table_permissions,
  NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
    WHERE d.defaclrole = owner_role.oid AND d.defaclnamespace IN (0, n.oid)
      AND d.defaclobjtype = 'S' AND acl.grantee = app_role.oid) AS no_sequence_defaults,
  NOT EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) acl
    WHERE d.defaclrole = owner_role.oid AND d.defaclnamespace IN (0, n.oid)
      AND d.defaclobjtype IN ('r', 'S') AND (acl.grantee = 0 OR
        (acl.grantee = app_role.oid AND acl.is_grantable))) AS no_public_or_delegable_defaults
FROM pg_catalog.pg_roles r
CROSS JOIN pg_catalog.pg_roles owner_role
CROSS JOIN pg_catalog.pg_roles app_role
CROSS JOIN pg_catalog.pg_namespace n
WHERE r.rolname = current_user AND owner_role.rolname = 'cloud_ai_migrator'
  AND app_role.rolname = 'cloud_ai_app' AND n.nspname = 'cloud_ai'`
const CHECKS = Object.freeze(['role_identity', 'database_identity', 'controlled_search_path', 'read_only_session',
  'restricted_role', 'no_role_memberships', 'schema_owner', 'schema_usage', 'schema_create_expected',
  'no_database_create', 'database_connect', 'statement_timeout', 'lock_timeout', 'idle_transaction_timeout',
  'restricted_table_permissions', 'no_sequence_defaults', 'no_public_or_delegable_defaults'])

async function bounded(operation, ms, client) {
  let timer
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { client.connection?.stream?.destroy() } catch { /* Still reject safely. */ }
        reject(new Error('Database verification operation timed out.'))
      }, ms)
    })])
  } finally { clearTimeout(timer) }
}

async function verifyRole(Client, config) {
  const result = { role: config.user, connected: false, checks: Object.fromEntries(CHECKS.map(k => [k, false])),
    completed: false }
  let client, connectionError = false
  try {
    client = new Client({ ...config, options: `${config.options} -c default_transaction_read_only=on` })
    // Idle errors and server notices must never reach raw stderr/diagnostics.
    client.on('error', () => { connectionError = true })
    await bounded(() => client.connect(), config.connectionTimeoutMillis, client)
    result.connected = true
    const response = await bounded(() => client.query({ text: QUERY, values: [config.user] }), config.query_timeout, client)
    if (response.rows.length !== 1 || connectionError) return result
    for (const key of CHECKS) result.checks[key] = response.rows[0][key] === true
    result.completed = true
  } catch { /* No raw driver errors, SQL parameters, credentials or causes escape. */ }
  finally {
    if (client) {
      try { await bounded(() => client.end(), 2000, client) } catch { result.completed = false }
    }
    if (connectionError) result.completed = false
  }
  return result
}

async function verifyBoth({ Client, loadMigration = loadMigrationDatabaseConfig, loadRuntime = loadRuntimeDatabaseConfig }) {
  // Validate BOTH files before opening either connection. Each has its own login.
  const configs = [loadMigration(), loadRuntime()]
  if (configs[0].user !== 'cloud_ai_migrator' || configs[1].user !== 'cloud_ai_app') {
    throw new Error('Private database role configuration is invalid.')
  }
  const results = []
  for (const config of configs) results.push(await verifyRole(Client, config))
  return results
}
module.exports = { verifyBoth, QUERY, CHECKS }
