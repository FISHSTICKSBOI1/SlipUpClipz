'use strict'

const { randomUUID } = require('node:crypto')
const { fail, identifier } = require('../domain.cjs')
const { digest } = require('../reference-storage.cjs')
const { encryptAudio, decryptAudio } = require('../private-audio.cjs')
const { inspectWav } = require('../wav.cjs')

const maxBytes = 1048576
const unavailable = () => fail('storage_unavailable', 503)
const forbidden = () => fail('storage_forbidden', 403)

function binding(target, signal) {
  if (signal?.aborted) fail('generation_stopped')
  const owner = identifier(target.owner)
  const writeId = identifier(target.writeId)
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(writeId)) forbidden()
  const reference = target.referenceId !== undefined
  const id = identifier(reference ? target.referenceId : target.jobId)
  const objectKey = reference ? `tmp/references/${id}` : `tmp/outputs/${id}/${writeId}`
  if (target.objectKey !== objectKey) forbidden()
  return { owner, writeId, objectKey, ...(reference ? { referenceId: id } : { jobId: id }) }
}

function createPostgresAudioBroker({ tx, one, key }) {
  const credential = Buffer.from(key)
  const args = b => [b.objectKey, b.owner, b.writeId]
  const find = (c, b) => one(c, `SELECT *, expires_at>clock_timestamp() AS live
    FROM cloud_ai.private_media_objects WHERE object_key=$1 AND account_id=$2 AND write_id=$3`, args(b))
  const decrypt = (b, row) => decryptAudio(credential, b, row.sha256, row.expires_at.getTime(), row.ciphertext)
  return Object.freeze({
    close: () => credential.fill(0),
    async put(target, bytes, { signal, expiresAt, sha256 } = {}) {
      const b = binding(target, signal)
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxBytes) fail('invalid_audio')
      const audio = Buffer.from(bytes)
      inspectWav(audio, { reference: b.referenceId !== undefined })
      const hash = digest(audio)
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 900000 ||
          (sha256 !== undefined && sha256 !== hash)) unavailable()
      const expires = new Date(expiresAt)
      const encrypted = encryptAudio(credential, b, hash, expiresAt, audio)
      return tx(async c => {
        if (signal?.aborted) fail('generation_stopped')
        const writable = b.referenceId !== undefined
          ? await one(c, `SELECT 1 FROM cloud_ai.reference_uploads u JOIN cloud_ai.consents a USING(consent_id)
            WHERE u.reference_id=$1 AND u.account_id=$2 AND u.write_id=$3 AND u.sha256=$4
            AND u.state='writing' AND u.expires_at=$5 AND u.expires_at>clock_timestamp()
            AND a.status='verified' AND a.expires_at>clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM cloud_ai.account_deletion_requests d WHERE d.account_id=u.account_id)
            FOR SHARE OF u`, [b.referenceId, b.owner, b.writeId, hash, expires])
          : await one(c, `SELECT 1 FROM cloud_ai.job_writes w JOIN cloud_ai.jobs j USING(job_id)
            WHERE j.job_id=$1 AND j.account_id=$2 AND w.write_id=$3 AND w.object_key=$4
            AND w.state='pending' AND j.status='running' AND j.run_until>clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM cloud_ai.account_deletion_requests d WHERE d.account_id=j.account_id)
            FOR SHARE OF w,j`, [b.jobId, b.owner, b.writeId, b.objectKey])
        if (!writable) forbidden()
        const inserted = await one(c, `INSERT INTO cloud_ai.private_media_objects
          (object_key,account_id,write_id,expires_at,sha256,ciphertext) VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT(object_key) DO NOTHING RETURNING object_key`, [...args(b), expires, hash, encrypted])
        if (!inserted) {
          const row = await find(c, b)
          if (!row?.ciphertext || row.fence_id || !row.live ||
              row.sha256 !== hash || row.expires_at.getTime() !== expiresAt) unavailable()
          decrypt(b, row)
        }
        return { ...b, sha256: hash, durable: true, immutable: true, closed: true }
      })
    },
    async read(target, { signal } = {}) {
      const b = binding(target, signal)
      return tx(async c => {
        const row = await find(c, b)
        if (signal?.aborted) fail('generation_stopped')
        if (!row?.live || !row.ciphertext || row.fence_id) fail('output_unavailable', 410)
        return decrypt(b, row)
      })
    },
    async fence(target, { signal } = {}) {
      const b = binding(target, signal)
      return tx(async c => {
        // Only a matching upload or job write can reserve a previously unused key.
        const source = b.referenceId !== undefined
          ? await one(c, `SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id=$1 AND account_id=$2
            AND write_id=$3 FOR SHARE`, [b.referenceId, b.owner, b.writeId])
          : await one(c, `SELECT 1 FROM cloud_ai.job_writes w JOIN cloud_ai.jobs j USING(job_id)
            WHERE j.job_id=$4 AND j.account_id=$2 AND w.write_id=$3 AND w.object_key=$1 FOR SHARE OF j,w`,
          args(b).concat(b.jobId))
        if (!source) {
          const row = await find(c, b)
          if (row?.fence_id) return { ...b, fenceId: row.fence_id, permanent: true, durable: true }
          forbidden()
        }
        const row = await one(c, `INSERT INTO cloud_ai.private_media_objects AS media
          (object_key,account_id,write_id,fence_id) VALUES($1,$2,$3,$4)
          ON CONFLICT(object_key) DO UPDATE SET fence_id=COALESCE(media.fence_id,EXCLUDED.fence_id)
          WHERE media.account_id=$2 AND media.write_id=$3 RETURNING fence_id`, [...args(b), randomUUID()])
        if (!row) forbidden()
        return { ...b, fenceId: row.fence_id, permanent: true, durable: true }
      })
    },
    async delete(target, { fenceId, signal } = {}) {
      const b = binding(target, signal)
      await tx(async c => {
        const row = await one(c, `UPDATE cloud_ai.private_media_objects SET ciphertext=NULL,sha256=NULL,expires_at=NULL
          WHERE object_key=$1 AND account_id=$2 AND write_id=$3 AND fence_id=$4 RETURNING fence_id`, [...args(b), fenceId])
        if (!row) forbidden()
      })
    },
    async verifyErasure(target, { fenceId, signal } = {}) {
      const b = binding(target, signal)
      return tx(async c => {
        const row = await find(c, b)
        return { ...b, fenceId: row?.fence_id, fenceActive: Boolean(row?.fence_id && row.fence_id === fenceId),
          payloadsRemaining: row?.ciphertext ? 1 : 0, pendingUploads: 0 }
      })
    },
  })
}

module.exports = { createPostgresAudioBroker }
