'use strict'

const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { error } = require('./protocol.cjs')
const { digest } = require('./profile.cjs')

const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)

// Local controlled-process adapter. The configured executable must not spawn
// descendants. A real GPU host needs an authoritative job/cgroup boundary.
function createLocalLauncher({ directory, executable, args = [], authorize }) {
  if (!path.isAbsolute(directory) || !path.isAbsolute(executable) || typeof authorize !== 'function') {
    throw error('controller_configuration')
  }
  const commandArgs = [...args]
  const active = new Map()
  function key(binding) {
    const {jobId, executionId, workerId, epoch}=binding
    if (![jobId,executionId,workerId,epoch].every(uuid) || jobId===executionId) throw error('controller_invalid_request')
    return {jobId,executionId,workerId,epoch}
  }
  const file = (b, suffix) => path.join(directory, `${b.executionId}.${suffix}`)
  function record(target, value) {
    const fd=fs.openSync(target,'wx',0o600)
    try { fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  function read(target) {
    try { return JSON.parse(fs.readFileSync(target,'utf8')) }
    catch (e) { if(e.code==='ENOENT')return null;throw e }
  }
  function matches(row,b) {return row && Object.keys(b).every(k=>row[k]===b[k])}
  async function authorized(operation, binding) {
    const b=key(binding)
    if(await authorize(operation,{...binding,...b})!==true)throw error('controller_authentication')
    return b
  }

  const launcher=Object.freeze({
    async launch(binding) {
      const b=await authorized('launch',binding)
      if(binding.signal?.aborted || !Number.isSafeInteger(binding.deadline) || Date.now()>=binding.deadline ||
        typeof binding.fingerprint!=='string' || !/^[a-f0-9]{64}$/.test(binding.fingerprint) ||
        !Buffer.isBuffer(binding.input)||binding.input.length>4096)throw error('controller_invalid_request')
      const attemptId=randomUUID()
      try { record(file(b,'intent'),{...b,attemptId,fingerprint:binding.fingerprint}) }
      catch (e) { if(e.code==='EEXIST')throw error('controller_duplicate_execution');throw e }
      const proc=spawn(executable,commandArgs,{cwd:directory,env:{},windowsHide:true,stdio:['pipe','pipe','ignore']})
      const parts=[]
      let size=0, overflow=false
      const stop=()=>proc.kill()
      const deadline=setTimeout(stop,binding.deadline-Date.now())
      deadline.unref()
      let promise
      promise=new Promise((resolve,reject)=>{
        proc.stdout.on('data',chunk=>{
          size+=chunk.length
          if(size>12*1024*1024){overflow=true;stop()}else parts.push(chunk)
        })
        proc.stdin.on('error',()=>{})
        proc.once('error',()=>{})
        proc.once('close',(exitCode,signal)=>{
          clearTimeout(deadline)
          binding.signal?.removeEventListener('abort',stop)
          try {
            const wav=exitCode===0&&!overflow?Buffer.concat(parts):null
            record(file(b,'exit'),{...b,attemptId,pid:proc.pid??null,exitCode,signal,resultHash:wav&&digest(wav)})
            resolve({exitCode,wav})
          }catch(e){reject(e)}
          finally{active.delete(b.executionId)}
        })
      })
      active.set(b.executionId,{stop,promise})
      try { record(file(b,'pid'),{...b,attemptId,pid:proc.pid??null}) }
      catch { stop();await promise;throw error('controller_registry_unavailable') }
      binding.signal?.addEventListener('abort',stop,{once:true})
      if(binding.signal?.aborted)stop()
      proc.stdin.end(binding.input)
      return promise
    },
    async stopAndFence(binding) {
      const b=await authorized('fence',binding)
      let intent=read(file(b,'intent'))
      if(intent&&!matches(intent,b))throw error('controller_stale_authorization')
      const live=active.get(b.executionId)
      if(live){live.stop();await live.promise}
      if(!intent){
        // This competes with the exact launch create across launcher processes.
        try {record(file(b,'intent'),{...b,neverLaunched:true});intent=read(file(b,'intent'))}
        catch(e){if(e.code!=='EEXIST')throw e;intent=read(file(b,'intent'))}
      }
      if(!matches(intent,b))throw error('controller_stale_authorization')
      const exited=read(file(b,'exit'))
      const known=intent.neverLaunched===true || (matches(exited,b)&&exited.attemptId===intent.attemptId)
      return {...b,exited:!!known,fenced:!!known,resultHash:known?exited?.resultHash??null:null}
    },
    async verifyTermination(binding) {
      const b=await authorized('verify',binding)
      const intent=read(file(b,'intent')), exited=read(file(b,'exit'))
      if(!matches(intent,b))return false
      const observed=matches(exited,b)&&exited.attemptId===intent.attemptId
      if(binding.state==='succeeded')return observed&&exited.exitCode===0&&
        typeof binding.resultHash==='string'&&exited.resultHash===binding.resultHash
      return intent.neverLaunched===true||!!observed
    },
  })
  return launcher
}

module.exports = { createLocalLauncher }
