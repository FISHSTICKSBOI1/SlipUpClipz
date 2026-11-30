'use strict'
const { readFileSync, realpathSync, existsSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createHash, randomBytes, pbkdf2Sync, createHmac } = require('node:crypto')
const { join, resolve } = require('node:path')
const { Client } = require('../../netlify/lib/cloud-ai/node_modules/pg')
const { createLocalAudioBroker } = require('../../netlify/lib/cloud-ai/private-audio-local.cjs')
const database = 'slipupclipz_cloud_ai'
const roles = ['cloud_ai_app', 'cloud_ai_gpu_controller', 'cloud_ai_enroller', 'cloud_ai_broker']
const bootstrap = 'cloud_ai_pilot_bootstrap'
const files = ['migrations/001_cloud_ai.sql', 'controller-migrations/002_controller.sql',
  'reference-migrations/003_private_references.sql', 'host-migrations/004_worker_generations.sql',
  'shared-gpu-migrations/005_shared_gpu.sql', 'shared-gpu-migrations/006_shared_gpu_controller_grants.sql',
  'shared-gpu-migrations/007_pilot_service_grants.sql']
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function verifier(password) {
  const salt = randomBytes(16)
  const key = pbkdf2Sync(password, salt, 4096, 32, 'sha256')
  const mac = label => createHmac('sha256', key).update(label, 'ascii').digest()
  return 'SCRAM-SHA-256$4096:' + salt.toString('base64') + '$' +
    createHash('sha256').update(mac('Client Key')).digest('base64') + ':' + mac('Server Key').toString('base64')
}

async function verify({ passwords, data, mode, brokerKey }) {
  if (!['initialize', 'verify'].includes(mode) ||
      !/^[a-f0-9]{64}$/.test(brokerKey ?? '') ||
      ![bootstrap, ...roles].every(role => /^[a-f0-9]{64}$/.test(passwords?.[role] ?? ''))) throw Error()
  const config = { host: '127.0.0.1', port: 45483, ssl: false, connectionTimeoutMillis: 3000, query_timeout: 9000,
    options: '-c search_path=pg_catalog', application_name: 'cloud-ai-pilot-bootstrap' }
  async function connect(user, db, work) {
    const client = new Client({ ...config, user, database: db, password: passwords[user] })
    try { await client.connect(); return await work(client) }
    finally { await client.end() }
  }
  async function verifyCluster(client) {
    const { rows: [transport] } = await client.query(`SELECT current_setting('data_directory') AS data,
      current_setting('listen_addresses') AS host, inet_server_addr()::text AS ip, current_user AS actor,
      current_setting('server_version_num')::int/10000 AS major`)
    if (realpathSync(transport.data) !== realpathSync(data) || transport.host !== '127.0.0.1' ||
        transport.ip !== '127.0.0.1/32' && transport.ip !== '127.0.0.1' ||
        Number(transport.major) !== 17 || transport.actor !== bootstrap) throw Error()
    const { rows } = await client.query('SELECT auth_method,error FROM pg_hba_file_rules')
    if (!rows.length || rows.some(row => row.error || row.auth_method !== 'scram-sha-256')) throw Error()
  }

  if (mode === 'initialize') await connect(bootstrap, 'postgres', async client => {
    await verifyCluster(client)
    const { rows } = await client.query("SELECT datname FROM pg_database WHERE datname NOT IN ('postgres','template0','template1')")
    if (rows.length) throw Error()
    await client.query("REVOKE CONNECT,TEMPORARY ON DATABASE postgres,template0,template1 FROM PUBLIC")
    await client.query('CREATE ROLE cloud_ai_migrator NOLOGIN NOINHERIT')
    for (const role of roles) await client.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB
      NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 4 PASSWORD '${verifier(passwords[role])}'`)
    await client.query('CREATE DATABASE slipupclipz_cloud_ai OWNER cloud_ai_migrator')
    await client.query('REVOKE ALL ON DATABASE slipupclipz_cloud_ai FROM PUBLIC')
    await client.query('GRANT CONNECT ON DATABASE slipupclipz_cloud_ai TO '+roles.join(','))
  })
  const migrations = files.map(file => {
    const sql = readFileSync(resolve(__dirname, '../../db/cloud-ai', file), 'utf8')
    return { file, sql, checksum: hash(sql) }
  })
  await connect(bootstrap, database, async client => {
    await verifyCluster(client)
    if (mode === 'initialize') {
      await client.query('BEGIN')
      try {
        await client.query('CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator')
        await client.query('GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app')
        await client.query('SET LOCAL ROLE cloud_ai_migrator')
        await client.query('CREATE TABLE cloud_ai.pilot_migration_history (version text PRIMARY KEY, sha256 text NOT NULL)')
        for (const entry of migrations) {
          await client.query(entry.sql)
          await client.query('INSERT INTO cloud_ai.pilot_migration_history VALUES ($1,$2)',[entry.file,entry.checksum])
        }
        await client.query('COMMIT')
      } catch (cause) { await client.query('ROLLBACK'); throw cause }
    }
    const { rows } = await client.query('SELECT version,sha256 FROM cloud_ai.pilot_migration_history')
    if (rows.length !== migrations.length || migrations.some(entry =>
      !rows.some(row => row.version === entry.file && row.sha256 === entry.checksum))) throw Error()
    const privileges=await client.query(`SELECT rolname,rolcanlogin, rolsuper OR rolcreaterole OR rolcreatedb OR
      rolreplication OR rolbypassrls OR rolinherit AS elevated,
      EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS membership
      FROM pg_roles WHERE rolname=ANY($1)`, [roles])
    if (privileges.rowCount !== roles.length || privileges.rows.some(role => !role.rolcanlogin || role.elevated || role.membership)) throw Error()
  })
  for (const role of roles) await connect(role, database, async client => {
    const deny = async sql => {
      let code
      await client.query('BEGIN')
      try { await client.query(sql) } catch (failure) { code = failure.code }
      finally { await client.query('ROLLBACK') }
      if (code !== '42501') throw Error()
    }
    await deny('SELECT * FROM cloud_ai.pilot_migration_history')
    await deny('CREATE TABLE cloud_ai.disallowed(i int)')
    if (role !== 'cloud_ai_app') await deny('SELECT * FROM cloud_ai.ledger_entries')
    if (role !== 'cloud_ai_gpu_controller') await deny("UPDATE cloud_ai.shared_gpu SET state='{}' WHERE false")
    if (role !== 'cloud_ai_enroller') await deny('UPDATE cloud_ai.worker_generations SET invalidated_at=now() WHERE false')
    if (role !== 'cloud_ai_broker') await deny("SELECT cloud_ai.confirm_reference_erasure('test','00000000-0000-4000-8000-000000000000')")
  })
  console.log('PASS PostgreSQL 17 exact loopback cluster, SCRAM, seven migration checksums, four restricted roles and permission denials')
  // Initialize empty encrypted media storage. Until explicitly composed with
  // a scoped authorizer, this verification handle cannot read or write audio.
  const key = Buffer.from(brokerKey, 'hex')
  try {
    const broker = createLocalAudioBroker({ filename: join(data, '..', 'private-media.sqlite'), key, authorize: () => false })
    broker.close()
  } finally { key.fill(0) }
  console.log('PASS protected media database and broker key open successfully')
}
async function run() {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const expected = join(process.env.LOCALAPPDATA, 'SlipUpClipzDev', 'cloud-ai-pilot-control', 'pgdata')
  if (input.data !== expected || realpathSync(expected) !== expected ||
      existsSync(join(expected, 'postmaster.pid'))) throw Error()
  const pgctl = join(process.env.ProgramFiles, 'PostgreSQL', '17', 'bin', 'pg_ctl.exe')
  const control = args => execFileSync(pgctl, ['-D',expected,...args], { windowsHide:true,stdio:'ignore',timeout:25000 })
  try {
    control(['-l',join(expected,'..','postgres.log'),'-o','-h 127.0.0.1 -p 45483 -c log_statement=none','-t','15','-w','start'])
    await verify(input)
  } finally {
    if (existsSync(join(expected,'postmaster.pid'))) {
      control(['-m','fast','-t','15','-w','stop'])
      console.log('PASS exact pilot PostgreSQL cluster stopped')
    }
  }
}
run().catch(() => { console.error('FAIL isolated pilot database verification'); process.exitCode = 1 })
