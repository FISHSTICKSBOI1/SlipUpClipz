'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {createPostgresRepository}=require('../../netlify/lib/cloud-ai/pg/repository.cjs')
const config={user:'cloud_ai_app',database:'slipupclipz_cloud_ai'}
test('pooled transactions set search path and timeouts locally before application SQL', async()=>{
  const pool=new EventEmitter(), calls=[]
  pool.connect=async()=>({
    async query(sql){calls.push(sql);return {rows:[]}},
    release(){},
  })
  const repo=createPostgresRepository({config:{...config,lock_timeout:1250},pool})
  assert.deepEqual(await repo.balance({owner:'test'}),{available:0,reserved:0})
  assert.equal(calls[0],'BEGIN ISOLATION LEVEL READ COMMITTED')
  assert.equal(calls[1],'SET LOCAL search_path TO pg_catalog; SET LOCAL statement_timeout = 10000; SET LOCAL lock_timeout = 1250; SET LOCAL idle_in_transaction_session_timeout = 10000')
  assert.match(calls[2],/^SELECT balance,held FROM cloud_ai.accounts/)
  assert.equal(calls[3],'COMMIT')
})
test('PostgreSQL transaction retries only rollback-safe serialization/deadlock errors and redacts failures',async()=>{
  for(const code of ['40001','40P01','08006','23505']){
    let attempts=0,commits=0,rollbacks=0,releases=0
    const pool=new EventEmitter()
    pool.connect=async()=>({query:async sql=>{
      if(sql.startsWith('BEGIN')){attempts++;return {}}
      if(sql==='ROLLBACK'){rollbacks++;return {}}
      if(sql==='COMMIT'){commits++;return {}}
      if(attempts===1)throw Object.assign(Error('secret-DO-NOT-LOG'),{code})
      return {rows:[{balance:'10',held:'1'}]}
    },release:()=>{releases++}})
    pool.end=async()=>{}
    const repo=createPostgresRepository({config,pool})
    if(['40001','40P01'].includes(code)){
      assert.deepEqual(await repo.balance({owner:'synthetic'}),{available:9,reserved:1});assert.equal(attempts,2);assert.equal(commits,1)
    }else await assert.rejects(repo.balance({owner:'synthetic'}),e=>e.code==='database_unavailable'&&!String(e).includes('secret'))
    assert.equal(rollbacks,1);assert.equal(releases,attempts)
  }
})
test('PostgreSQL adapter never accepts migration credentials and imports do not connect',()=>{
  assert.throws(()=>createPostgresRepository({config:{...config,user:'cloud_ai_migrator'}}),/Invalid runtime/)
  const files=require('../../netlify/lib/cloud-ai/pg/migrate.cjs').migrationFiles()
  assert.ok(files.length>0);for(const f of files){assert.match(f.checksum,/^[a-f0-9]{64}$/);assert.doesNotMatch(f.sql,/\b(?:DROP|TRUNCATE)\b/i)}
})

test('private PostgreSQL grants require the exact approved scope before inserting a write intent', async () => {
  const pool = new EventEmitter(), calls = []
  const at = 1_000_000, writeId = '58c639fd-1683-43bf-9f53-c92792950d66'
  const digest = 'a'.repeat(64), scope = 'b'.repeat(64), consentId = 'synthetic-consent'
  pool.connect = async () => ({
    async query(sql, args) {
      calls.push({ sql, args })
      if (sql.includes('JOIN cloud_ai.reference_consent_scopes')) return { rows: [{
        account_id: 'alice', reference_sha256: digest, request_digest: scope, evidence_id: 'synthetic',
        status: 'verified', scope: 'voice-cloning', expires_at: new Date(at + 100),
      }] }
      if (sql.startsWith('SELECT * FROM cloud_ai.reference_uploads')) return { rows: [{
        account_id: 'alice', reference_id: 'synthetic-ref', consent_id: consentId, sha256: digest,
        write_id: writeId, state: 'issued', expires_at: new Date(at + 100),
      }] }
      return { rows: [] }
    },
    release() {},
  })
  const repo = createPostgresRepository({ config, pool, privateReferences: true })
  const input = { owner: 'alice', consentId, sha256: digest, requestDigest: scope,
    referenceId: 'synthetic-ref', writeId, at, expiresAt: at + 60000 }
  await assert.rejects(repo.issueReference({ ...input, requestDigest: digest }), { code: 'verified_permission_required' })
  assert.equal(calls.some(c => c.sql.includes('INSERT INTO cloud_ai.reference_uploads')), false)
  calls.length = 0
  assert.equal((await repo.issueReference(input)).writeId, writeId)
  const lock = calls.findIndex(c => c.sql.includes('lock_consent'))
  const insert = calls.findIndex(c => c.sql.includes('INSERT INTO cloud_ai.reference_uploads'))
  assert.ok(lock >= 0 && insert > lock)
  assert.deepEqual(calls[insert].args, ['synthetic-ref', 'alice', consentId, digest, scope, writeId, new Date(at + 100)])
  assert.equal(calls.at(-1).sql, 'COMMIT')
})

test('PostgreSQL upload retry accepts only an exact ready record when finalization no longer writes', async () => {
  const pool = new EventEmitter()
  let lookup, allowReplay = true
  pool.connect = async () => ({
    async query(sql, args) {
      if (sql.includes('finish_reference_upload')) return { rows: [{ ok: false }] }
      if (sql.includes('JOIN cloud_ai.media_references')) {
        lookup = { sql, args }
        return { rows: allowReplay ? [{}] : [] }
      }
      return { rows: [] }
    },
    release() {},
  })
  const repo = createPostgresRepository({ config, pool, privateReferences: true })
  const input = { owner: 'alice', referenceId: 'synthetic-ref', writeId: '58c639fd-1683-43bf-9f53-c92792950d66',
    bytes: 48044, durationMs: 1000, at: 1_000_000 }
  await repo.finishReference(input)
  assert.match(lookup.sql, /u\.reference_id=\$1 AND u\.account_id=\$2 AND u\.write_id=\$3 AND u\.state='ready'/)
  assert.match(lookup.sql, /m\.byte_length=\$4 AND m\.duration_ms=\$5 AND u\.expires_at>clock_timestamp\(\)\s+AND c\.status='verified' AND c\.expires_at>clock_timestamp\(\)/)
  assert.deepEqual(lookup.args, [input.referenceId, input.owner, input.writeId, input.bytes, input.durationMs])
  allowReplay = false
  await assert.rejects(repo.finishReference(input), { code: 'reference_not_available' })
})

test('private cleanup fails closed without a separate acknowledgement authority', async () => {
  const pool = new EventEmitter()
  pool.connect = () => assert.fail('private cleanup must not acknowledge with runtime SQL')
  const input = { referenceId: 'synthetic-ref', writeId: '58c639fd-1683-43bf-9f53-c92792950d66' }
  const base = { config, pool, privateReferences: true }
  await assert.rejects(createPostgresRepository(base).acknowledgeReference(input), { code: 'reference_cleanup_unconfirmed' })
  let accepted
  const repo = createPostgresRepository({ ...base, confirmReferenceErasure: async value => {
    accepted = value
    return true
  } })
  await repo.acknowledgeCleanup({ kind: 'reference', intent: input })
  assert.deepEqual(accepted, input)
})
