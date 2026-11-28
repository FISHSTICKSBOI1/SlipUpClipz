'use strict'

const { DatabaseSync } = require('node:sqlite')
const { createCipheriv, createDecipheriv, randomBytes, randomUUID } = require('node:crypto')
const { isAbsolute } = require('node:path')
const { fail, identifier } = require('./domain.cjs')
const { digest } = require('./provider/profile.cjs')
const { inspectWav } = require('./wav.cjs')

// Offline private broker. The caller supplies a trusted service authorization
// callback and a dedicated protected local database path and key.
function createLocalAudioBroker({ filename, key, authorize, now = Date.now, maxReferenceTtlMs = 900_000 }) {
  if (!isAbsolute(filename) || !Buffer.isBuffer(key) || key.length !== 32 || typeof authorize !== 'function') {
    throw Error('Invalid local audio broker configuration')
  }
  const credential=Buffer.from(key), db=new DatabaseSync(filename)
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS audio (
      object_key TEXT PRIMARY KEY, owner TEXT NOT NULL, write_id TEXT NOT NULL,
      fence_id TEXT, expires INTEGER, sha256 TEXT, ciphertext BLOB
    ) STRICT`)
  const select=db.prepare('SELECT * FROM audio WHERE object_key=?')
  function atomic(run) {
    db.exec('BEGIN IMMEDIATE')
    try { const value=run();db.exec('COMMIT');return value }
    catch(e){db.exec('ROLLBACK');throw e}
  }
  async function target(operation,t,options) {
    const id=identifier(t.referenceId ?? t.jobId)
    const owner=identifier(t.owner), writeId=identifier(t.writeId)
    const reference=t.referenceId!==undefined
    const objectKey=reference?`tmp/references/${id}`:`tmp/outputs/${id}/${writeId}`
    if(t.objectKey!==objectKey)fail('storage_forbidden',403)
    const binding={owner,writeId,objectKey,...(reference?{referenceId:id}:{jobId:id})}
    if(await authorize(operation,binding,options)!==true || options?.signal?.aborted)fail('storage_forbidden',403)
    return binding
  }
  function lookup(t) {
    const row=select.get(t.objectKey)
    if(row&&(row.owner!==t.owner||row.write_id!==t.writeId))fail('storage_forbidden',403)
    return row
  }
  function aad(t,hash,expiry){return JSON.stringify([t.objectKey,t.owner,t.writeId,hash,expiry])}
  function decrypt(b,row) {
    const blob=Buffer.from(row.ciphertext)
    try {
      const decipher=createDecipheriv('aes-256-gcm',credential,blob.subarray(0,12))
      decipher.setAAD(Buffer.from(aad(b,row.sha256,row.expires)))
      decipher.setAuthTag(blob.subarray(-16))
      const bytes=Buffer.concat([decipher.update(blob.subarray(12,-16)),decipher.final()])
      if(digest(bytes)!==row.sha256)throw Error()
      return bytes
    } catch { fail('storage_unavailable',503) }
  }
  return Object.freeze({
    hasErasureFence(referenceId, writeId) {
      const row = select.get(`tmp/references/${identifier(referenceId)}`)
      return Boolean(row && row.write_id === writeId && row.fence_id && !row.ciphertext)
    },
    close() {
      try { db.close() } finally { credential.fill(0) }
    },
    async put(t,bytes,options={}) {
      inspectWav(bytes,{reference:t.referenceId!==undefined})
      bytes=Buffer.from(bytes)
      const b=await target('put',t,options)
      const hash=digest(bytes),{expiresAt}=options
      const maxTtl=t.referenceId===undefined ? 900_000 : maxReferenceTtlMs
      if(!Number.isSafeInteger(expiresAt)||expiresAt<=now()||expiresAt>now()+maxTtl||
         (options.sha256!==undefined&&options.sha256!==hash))fail('storage_unavailable',503)
      return atomic(()=>{
        const row=lookup(b)
        if(row){
          if(row.fence_id||row.sha256!==hash||row.expires!==expiresAt||!row.ciphertext)fail('storage_unavailable',503)
          decrypt(b,row)
        }else{
          const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',credential,iv)
          cipher.setAAD(Buffer.from(aad(b,hash,expiresAt)))
          const ciphertext=Buffer.concat([iv,cipher.update(bytes),cipher.final(),cipher.getAuthTag()])
          db.prepare('INSERT INTO audio VALUES (?,?,?,NULL,?,?,?)')
            .run(b.objectKey,b.owner,b.writeId,expiresAt,hash,ciphertext)
        }
        return {...b,sha256:hash,durable:true,immutable:true,closed:true}
      })
    },
    async read(t,options={}) {
      const b=await target('read',t,options), row=lookup(b)
      if(!row?.ciphertext||row.fence_id||row.expires<=now())fail('output_unavailable',410)
      return decrypt(b,row)
    },
    async fence(t,options={}) {
      const b=await target('erase',t,options)
      return atomic(()=>{
        const row=lookup(b), fenceId=row?.fence_id??randomUUID()
        db.prepare(`INSERT INTO audio VALUES (?,?,?,?,NULL,NULL,NULL)
          ON CONFLICT(object_key) DO UPDATE SET fence_id=excluded.fence_id`)
          .run(b.objectKey,b.owner,b.writeId,fenceId)
        return {...b,fenceId,permanent:true,durable:true}
      })
    },
    async delete(t,options={}) {
      const b=await target('erase',t,options)
      atomic(()=>{
        const row=lookup(b)
        if(!row?.fence_id||row.fence_id!==options.fenceId)fail('storage_forbidden',403)
        db.prepare('UPDATE audio SET ciphertext=NULL,sha256=NULL,expires=NULL WHERE object_key=?').run(b.objectKey)
      })
    },
    async verifyErasure(t,options={}) {
      const b=await target('erase',t,options), row=lookup(b)
      return {...b,fenceId:row?.fence_id,fenceActive:!!row?.fence_id&&row.fence_id===options.fenceId,
        payloadsRemaining:row?.ciphertext?1:0,pendingUploads:0}
    },
  })
}

function createBrokerOutputMedia(broker) {
  const target=(jobId,{owner,writeId,objectKey})=>({jobId,owner,writeId,objectKey})
  async function erase(binding, signal) {
    const {fenceId}=await broker.fence(binding,{signal})
    await broker.delete(binding,{fenceId,signal})
    const evidence=await broker.verifyErasure(binding,{fenceId,signal})
    if(!evidence.fenceActive||evidence.payloadsRemaining!==0||evidence.pendingUploads!==0) {
      fail('storage_unavailable',503)
    }
  }
  return Object.freeze({
    putOutput:(id,bytes,expiresAt,options)=>broker.put(target(id,options),bytes,
      {expiresAt,sha256:options.resultSha256,signal:options.signal}),
    readOutput:(id,options)=>broker.read(target(id,options),{signal:options.signal}),
    deleteOutput:(id,options)=>options.writeId ? erase(target(id,options),options.signal) : undefined,
    async reconcileWrite(options) {
      await erase(target(options.jobId,options),options.signal)
      return {writeId:options.writeId,closed:true,fenced:true}
    },
  })
}

module.exports = { createLocalAudioBroker, createBrokerOutputMedia }
