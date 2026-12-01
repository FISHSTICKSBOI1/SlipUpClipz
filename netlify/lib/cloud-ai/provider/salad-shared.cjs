'use strict'

const { pilotSetting, isPilotImage } = require('../pilot-config.cjs')
const { isDeepStrictEqual } = require('node:util')
const { registerIsolatedLifecycle } = require('./capabilities.cjs')
const brand = new WeakSet()
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const objects = ['allocating_count', 'creating_count', 'running_count', 'stopping_count']
const groupStates = new Set(['pending', 'running', 'stopped', 'succeeded', 'failed', 'deploying'])
const groupName = /^slipupclipz-cloud-desktop-[a-z0-9-]{1,34}$/
const gpu3090 = 'a5db5c50-cbcb-4596-ae80-6a0c8090d80f'

function matchesSaladGroup(group, approved) {
  const c = group.container
  return group.replicas === 1 && group.autostart_policy === false && group.pending_change === false &&
    group.restart_policy === 'never' && group.priority === 'high' &&
    !group.networking && !group.queue_connection && !group.queue_autoscaler &&
    !group['scheduled-scaling-enabled'] && !group.scheduled_scaling_enabled &&
    !group['scaling-actions']?.length && !group.scaling_actions?.length &&
    c?.image === approved.image && (c.priority === undefined || c.priority === 'high') &&
    c.image_caching === true && !Object.keys(c.environment_variables ?? {}).length &&
    isDeepStrictEqual(c.command, approved.command) &&
    c.resources?.cpu === 4 && c.resources.memory === 16384 && c.resources.storage_amount === 53687091200 &&
    isDeepStrictEqual(c.resources.gpu_classes, [approved.gpuClass]) &&
    ['startup_probe', 'readiness_probe', 'liveness_probe'].every(name =>
      isDeepStrictEqual(group[name], approved[name]))
}

function emptyStopped(group, instances) {
  return group.current_state?.status === 'stopped' && Array.isArray(instances) && instances.length === 0 &&
    objects.every(name => group.current_state?.instance_status_counts?.[name] === 0)
}

/** Staging-only control plane. The watchdog and worker registry are trusted server-side ports. */
function createIsolatedSaladProvider({ target, key, authority, send = fetch }) {
  if (target?.organization !== pilotSetting('saladOrganization') || target.project !== pilotSetting('saladProject') ||
      !groupName.test(target.group ?? '') || !uuid.test(target.id ?? '') ||
      !isPilotImage(target.image ?? '') || target.gpuClass !== gpu3090 || target.priority !== 'high' ||
      !Number.isSafeInteger(target.hourlyMicros) || target.hourlyMicros <= 0 ||
      !Array.isArray(target.command) || !target.command.length ||
      !['startup_probe', 'readiness_probe', 'liveness_probe'].every(name => target[name]?.exec?.command?.length) ||
      typeof key !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(key) ||
      !['claimOneShotStart', 'nextObservation', 'registeredWorker', 'sealedStop']
        .every(name => typeof authority?.[name] === 'function')) throw Error('salad_pilot_configuration')
  const approved = structuredClone(target)
  const path = `https://api.salad.com/api/public/organizations/${pilotSetting('saladOrganization')}/projects/${pilotSetting('saladProject')}/containers/` + approved.group

  async function request(suffix, method, signal) {
    try {
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || signal?.aborted) throw Error()
      const timeout = AbortSignal.timeout(4000)
      const response = await send(path + suffix, {
        method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        cache: 'no-store', headers: { 'Salad-Api-Key': key },
      })
      if (response.status !== (method === 'GET' ? 200 : 202)) {
        await response.body?.cancel()
        throw Error()
      }
      if (method === 'GET') return await response.json()
      await response.body?.cancel()
    } catch {
      throw Error('salad_management_unavailable')
    }
  }

  async function exactGroup(signal) {
    const group = await request('', 'GET', signal)
    if (group?.id !== approved.id || group.name !== approved.group ||
        group.organization_name !== pilotSetting('saladOrganization') || group.project_name !== pilotSetting('saladProject')) throw Error('salad_target_unverified')
    return group
  }

  async function snapshot(signal) {
    const [group, list] = await Promise.all([exactGroup(signal), request('/instances', 'GET', signal)])
    if (!Array.isArray(list?.instances)) throw Error('salad_inventory_unverified')
    return { group, instances: list.instances }
  }

  function binding(input) {
    const { leaseId, gpuClass, priority, deadline, hourlyMicros } = input
    if (!uuid.test(leaseId ?? '') || gpuClass !== approved.gpuClass || priority !== approved.priority ||
        !Number.isSafeInteger(deadline) || hourlyMicros !== approved.hourlyMicros) throw Error('salad_lease_mismatch')
    return Object.freeze({ leaseId, groupId: approved.id, group: approved.group, deadline, image: approved.image, hourlyMicros })
  }

  const provider = Object.freeze({
    async start(input) {
      const bind = binding(input)
      const { group, instances } = await snapshot(input.signal)
      if (!matchesSaladGroup(group, approved) || !emptyStopped(group, instances)) throw Error('salad_start_preflight')
      // The authority atomically consumes this group's only Start permit, after verifying
      // the independent watchdog is armed for this lease/deadline. Lost replies stay consumed.
      if (await authority.claimOneShotStart(bind, input.signal) !== true) throw Error('salad_start_not_armed')
      await request('/start', 'POST', input.signal)
    },
    async observe(input) {
      const bind = binding(input)
      // Allocate the sequence before reading the provider, so delayed snapshots cannot supersede new ones.
      const sequence = await authority.nextObservation(bind, input.signal)
      if (!Number.isSafeInteger(sequence) || sequence < 1) throw Error('salad_observation_sequence')
      const result = { leaseId: bind.leaseId, sequence }
      // Empty inventory alone cannot fence a delayed Start. A durable receipt attests to
      // permanent retirement of this exact one-shot group and revocation of its worker epoch.
      // Check before reading the provider because the retired group may already be deleted.
      if (await authority.sealedStop(bind, input.signal) === true) return { ...result, phase: 'stopped', fenced: true }
      if (typeof authority.supervisionIsCurrent === 'function' &&
          !await authority.supervisionIsCurrent(bind,input.signal)) return { ...result,phase:'interrupted' }
      const { group, instances } = await snapshot(input.signal)
      if (emptyStopped(group, instances)) return { ...result, phase: input.wasReady ? 'interrupted' : 'starting' }
      const status = group.current_state?.status
      const counts = group.current_state?.instance_status_counts
      const count = objects.map(name => counts?.[name])
      const validCount = count.every(n => Number.isSafeInteger(n) && n >= 0) &&
        count.reduce((total, n) => total + n, 0) <= 1
      if (!matchesSaladGroup(group, approved) || !groupStates.has(status) || ['failed', 'succeeded', 'stopped'].includes(status) ||
          !validCount || instances.length > 1) return { ...result, phase: 'interrupted' }
      if (!instances.length) return { ...result, phase: status === 'running' ? 'interrupted' : 'allocating' }
      const instance = instances[0]
      if (!uuid.test(instance?.id ?? '')) return { ...result, phase: 'interrupted' }
      if (instance.state === 'allocating') return { ...result, phase: 'allocating' }
      if (instance.state === 'downloading') {
        const progress = instance.pulling_progress
        return { ...result, phase: 'downloading', ...(Number.isFinite(progress) && progress >= 0 && progress <= 100
          ? { downloadPercent: Math.floor(progress) } : {}) }
      }
      if (instance.state === 'creating') return { ...result, phase: 'initializing' }
      if (instance.state !== 'running') return { ...result, phase: 'interrupted' }
      const worker = await authority.registeredWorker(bind, instance.id, input.signal)
      if (worker === 'replaced') return { ...result, phase: 'interrupted' }
      const ready = status === 'running' && instance.started === true && instance.ready === true && worker === 'verified'
      return { ...result, phase: ready ? 'ready' : 'initializing' }
    },
    async stop(input) {
      binding(input)
      // Configuration drift must not prevent stopping the verified group.
      await exactGroup(input.signal)
      await request('/stop', 'POST', input.signal)
    },
  })
  registerIsolatedLifecycle(provider)
  brand.add(provider)
  return provider
}

module.exports = {
  createIsolatedSaladProvider, isIsolatedSaladProvider: provider => brand.has(provider),
  matchesSaladGroup, emptyStopped, groupName, uuid, gpu3090,
}
