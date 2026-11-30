'use strict'

const { error } = require('./protocol.cjs')

// Read-only. This observation is deliberately not a controller receipt.
async function observeRunpodPod({podId, name, token, signal, request = fetch}) {
  if (typeof podId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(podId) ||
      typeof name !== 'string' || !name || typeof token !== 'string' || !token || /\s/.test(token)) {
    throw error('controller_configuration')
  }
  const unknown = {podId, observation:'unknown'}
  try {
    const response = await request('https://api.runpod.io/v2/pods/' + podId,{
      method:'GET',redirect:'error',headers:{authorization:'Bearer '+token},
      signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    })
    if (response.status === 404) return {podId, observation:'not_found'}
    if (response.status !== 200 || !response.body) return unknown
    const parts = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 262144) return unknown
      parts.push(chunk)
    }
    const pod = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (pod.id !== podId || pod.name !== name || pod.cloud !== 'SECURE' ||
        !['PROVISIONING','STARTING','RUNNING','EXITED','ERROR','TERMINATED'].includes(pod.status)) return unknown
    return {podId, observation:pod.status.toLowerCase()}
  } catch { return unknown }
}

module.exports = { observeRunpodPod }
