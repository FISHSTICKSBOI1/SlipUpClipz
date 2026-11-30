'use strict'
const { randomUUID } = require('node:crypto')
const { seal, open, error, bounded } = require('./protocol.cjs')
const { PROFILE_DIGEST } = require('./profile.cjs')
const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x)
const sha256 = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const terminal = s => ['succeeded','failed','cancelled','absent_fenced'].includes(s)
// Pure per-execution transition. Repository must serialize capacity + replay + row
// changes in ONE transaction; this is not the financial repository snapshot API.
function transition(row, r, occupied, capacity) {
  const p = r.payload || {}, at = r.at
  if (row && row.jobId !== r.jobId) throw error('controller_identity_conflict')
  if (r.workerPrincipal && (p.workerId !== r.workerPrincipal ||
      (row?.owner && row.owner !== r.workerPrincipal))) throw error('controller_authentication')
  if ((r.workerPrincipal || ['claim','start','finish'].includes(r.operation)) && row?.owner &&
      (row.hostGeneration ?? null) !== (r.hostGeneration ?? null)) {
    throw error('controller_stale_authorization')
  }
  if (!row) {
    if (!['submit','cancel'].includes(r.operation)) return { row: null, reply: { state: 'unknown' } }
    row = { jobId:r.jobId, executionId:r.executionId, state:r.operation === 'cancel' ? 'absent_fenced' : 'accepted',
      epoch:randomUUID(), owner:null, until:0, cancel:false, receiptId:null, resultHash:null,
      fingerprint:p.fingerprint || null, cleanupPending:false }
    if (r.operation === 'submit' && (p.profileDigest !== PROFILE_DIGEST || !sha256(p.fingerprint))) throw error('controller_invalid_submission')
    if (r.operation === 'submit' && p.targetWorker !== undefined) {
      const { id, hostGeneration } = p.targetWorker ?? {}
      if (!r.requireBoundWorker || !uuid(id) || !uuid(hostGeneration)) throw error('controller_invalid_submission')
      row.owner = id
      row.hostGeneration = hostGeneration
    } else if (r.operation === 'submit' && r.requireBoundWorker) throw error('controller_invalid_submission')
    if (terminal(row.state)) row.receiptId = randomUUID()
  } else if (r.operation === 'submit') throw error('controller_duplicate_execution')
  const next = { ...row }
  if (r.operation === 'claim' && next.state === 'accepted') {
    if ((r.hostGeneration || p.fingerprint !== undefined) &&
        (!sha256(p.fingerprint) || p.fingerprint !== next.fingerprint)) {
      throw error('controller_invalid_submission')
    }
    if (occupied >= capacity) throw error('controller_capacity')
    next.state='authorized'; next.owner=p.workerId; next.epoch=randomUUID(); next.until=at+5000
    if (r.hostGeneration) next.hostGeneration=r.hostGeneration
  } else if (r.operation === 'start') {
    if (next.state !== 'authorized' || next.cancel || next.until <= at || p.epoch !== next.epoch || p.workerId !== next.owner) throw error('controller_stale_authorization')
    next.state='running'
  } else if (r.operation === 'cancel' && !terminal(next.state)) {
    next.cancel=true
    // Authorized but not started: serialized start can no longer succeed.
    if (next.state !== 'running') { next.state='cancelled'; next.epoch=randomUUID() }
  } else if (r.operation === 'finish') {
    if (terminal(next.state)) throw error('controller_terminal_conflict')
    if (next.state !== 'running' || p.epoch !== next.epoch || p.workerId !== next.owner || p.simulatedStopped !== true || !['succeeded','failed','cancelled'].includes(p.state)) throw error('controller_invalid_receipt')
    if (p.state === 'succeeded' && !sha256(p.resultHash)) throw error('controller_invalid_receipt')
    next.state=next.cancel ? 'cancelled' : p.state
    next.resultHash=next.state==='succeeded' ? p.resultHash : null
    if (r.terminationReceiptId) next.receiptId=r.terminationReceiptId
  }
  if (terminal(next.state) && !next.receiptId) next.receiptId=randomUUID()
  if (terminal(next.state)) next.cleanupPending=true
  return { row:next, reply:{...next, profileDigest:PROFILE_DIGEST, simulationOnly:true,
    terminal:terminal(next.state), fenced:terminal(next.state), durable:terminal(next.state) } }
}
function createController({ repository, clientKey, workerKey, authenticateWorker, verifyTermination,
  requireTerminationReceipt=false, now=Date.now }) {
  const validKey = key => Buffer.isBuffer(key) && key.length === 32
  if (!validKey(clientKey) || (authenticateWorker === undefined
    ? !validKey(workerKey) || clientKey.equals(workerKey)
    : typeof authenticateWorker !== 'function' || workerKey !== undefined) ||
    (verifyTermination !== undefined && (typeof verifyTermination !== 'function' || !authenticateWorker)) ||
    (requireTerminationReceipt && !verifyTermination)) {
    throw error('controller_configuration')
  }
  const clientCredential=Buffer.from(clientKey)
  const workerCredential=workerKey && Buffer.from(workerKey)
  return Object.freeze({ transportSecurity:'in-process-only; verified TLS required before remote use',
    async exchange(role, frame, peer) {
      if(role!=='client'&&role!=='worker')throw error('controller_authentication')
      let key=role==='client'?clientCredential:workerCredential, workerPrincipal, workerExpiresAt, hostGeneration, credentialPin
      if(role==='worker' && authenticateWorker){
        let worker
        try { worker=await bounded(signal=>authenticateWorker(peer,{signal}),2000) }
        catch { throw error('controller_authentication') }
        if(!uuid(worker?.id)||!validKey(worker?.key)||clientCredential.equals(worker.key)||
          !Number.isSafeInteger(worker.expiresAt)||worker.expiresAt<=now()||
          (worker.hostGeneration!==undefined&&!uuid(worker.hostGeneration)))throw error('controller_authentication')
        key=Buffer.from(worker.key)
        workerPrincipal=worker.id
        workerExpiresAt=worker.expiresAt
        hostGeneration=worker.hostGeneration
        credentialPin=worker.credentialPin
      }
      const r=open(key,'request',frame)
      delete r.terminationReceiptId
      const allowed=role==='client'?['submit','status','cancel']:['claim','start','status','finish']
      if (!allowed.includes(r.operation)||!uuid(r.requestId)||!uuid(r.executionId)||!uuid(r.jobId)||r.jobId===r.executionId||
          !Number.isSafeInteger(r.expiresAt)||r.expiresAt<=now()||r.expiresAt>now()+30000||
          (role==='worker' && !uuid(r.payload?.workerId))) throw error('controller_invalid_request')
      if(workerPrincipal&&(r.payload.workerId!==workerPrincipal||r.expiresAt>workerExpiresAt))
        throw error('controller_authentication')
      if(role==='worker' && r.operation==='finish' && verifyTermination){
        const { epoch, state, resultHash }=r.payload
        if(!uuid(epoch)||!['succeeded','failed','cancelled'].includes(state)||
          (state==='succeeded'?!sha256(resultHash):resultHash!=null))throw error('controller_invalid_receipt')
        const binding=Object.freeze({jobId:r.jobId,executionId:r.executionId,workerId:workerPrincipal,epoch,state,
          resultHash:resultHash??null,...(hostGeneration&&{hostGeneration})})
        let verified
        try { verified=await bounded(signal=>verifyTermination(binding,{signal}),Math.min(2000,r.expiresAt-now())) }
        catch { throw error('controller_termination_unverified') }
        if((!uuid(verified?.receiptId)&&(requireTerminationReceipt||verified!==true))||r.expiresAt<=now())throw error('controller_termination_unverified')
        // Only the trusted verifier may supply the identity of the local evidence.
        if(verified!==true)r.terminationReceiptId=verified.receiptId
        r.payload={...r.payload,simulatedStopped:true}
      }
      let result
      // Only the transport verifier may establish a principal.
      try { result=await bounded(()=>repository.apply({...r,workerPrincipal,hostGeneration,credentialPin,
        requireBoundWorker:requireTerminationReceipt,at:now()}),5000) }
      catch(e){throw error(/^controller_[a-z_]+$/.test(e?.code)?e.code:'controller_registry_unavailable')}
      return seal(key,'response',{requestId:r.requestId,executionId:r.executionId,jobId:r.jobId,payload:result})
    } })
}
function createChannel({controller,key,role,now=Date.now}) {
  return async (operation,identity,payload={}) => {
    const requestId=randomUUID()
    const response=open(key,'response',await bounded(()=>controller.exchange(role,seal(key,'request',{
      requestId,operation,...identity,payload,expiresAt:now()+5000 })),5000))
    if(response.requestId!==requestId||response.executionId!==identity.executionId||response.jobId!==identity.jobId)throw error('controller_response_identity')
    return response.payload
  }
}
module.exports={transition,createController,createChannel,terminal}
