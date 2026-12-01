'use strict'
// Local contract harness. No sockets, URLs, fetch, SDK, environment secrets or I/O.
// Real transport still requires independently verified TLS/worker identity.
const { randomBytes, createCipheriv, createDecipheriv, hkdfSync } = require('node:crypto')
const { CloudError } = require('../domain.cjs')
const PROTOCOL = 'slipup-gpu-simulation-v1'
const MAX_PLAINTEXT = 17 * 1024 * 1024
function error(code='provider_protocol_error') { return new CloudError(code, 503) }
function keyFor(key, direction) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || !['request','response'].includes(direction)) throw error()
  return Buffer.from(hkdfSync('sha256', key, Buffer.from(PROTOCOL), Buffer.from(direction), 32))
}
function seal(key, direction, message) {
  const raw = Buffer.from(JSON.stringify(message))
  if (raw.length > MAX_PLAINTEXT) throw error('provider_payload_limit')
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keyFor(key,direction), iv)
  cipher.setAAD(Buffer.from(`${PROTOCOL}:${direction}`))
  const data = Buffer.concat([cipher.update(raw), cipher.final()])
  return { protocol: PROTOCOL, iv: iv.toString('base64'), data: data.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}
function base64(value, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max/3)*4 || value.length%4!==0) throw error()
  const bytes=Buffer.from(value,'base64')
  if (bytes.length > max || bytes.toString('base64')!==value) throw error()
  return bytes
}
function open(key, direction, frame) {
  try {
    if (frame?.protocol !== PROTOCOL) throw error()
    const iv=base64(frame.iv,12),tag=base64(frame.tag,16),data=base64(frame.data,MAX_PLAINTEXT)
    if(iv.length!==12||tag.length!==16)throw error()
    const decipher=createDecipheriv('aes-256-gcm',keyFor(key,direction),iv)
    decipher.setAAD(Buffer.from(`${PROTOCOL}:${direction}`));decipher.setAuthTag(tag)
    return JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8'))
  } catch { throw error('provider_authentication_failed') }
}
async function bounded(operation, timeoutMs, signal) {
  if(!Number.isFinite(timeoutMs)||timeoutMs<=0)throw error('provider_timeout')
  const controller=new AbortController()
  let timer,abort
  const stop=new Promise((_,reject)=>{
    abort=()=>{controller.abort();reject(error('generation_stopped'))}
    if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true})
    timer=setTimeout(()=>{controller.abort();reject(error('provider_timeout'))},timeoutMs)
  })
  try {
    return await Promise.race([stop,Promise.resolve().then(()=>{
      if(controller.signal.aborted)throw error('generation_stopped')
      return operation(controller.signal)
    })])
  } finally { clearTimeout(timer);signal?.removeEventListener('abort',abort) }
}
module.exports={ PROTOCOL, seal, open, base64, bounded, error }
