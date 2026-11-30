'use strict'

const { createCloudService } = require('./service.cjs')
const { createCloudHandler } = require('./http.cjs')
const { createBrokerOutputMedia } = require('./private-audio-local.cjs')
const { createChannel } = require('./provider/controller.cjs')
const { createWorkerTlsServer } = require('./provider/worker-tls.cjs')
const { createIsolatedSaladProvider } = require('./provider/salad-shared.cjs')
const { createSaladPilotAuthority } = require('./provider/salad-authority.cjs')
const { createPilotWorkerBroker, createIsolatedHostedProvider } = require('./provider/hosted-pilot.cjs')
const { createControllerRepository } = require('./pg/controller-repository.cjs')
const { pilotAccountsFor } = require('./pilot-auth.cjs')
const { isSyntheticPilotMedia } = require('./pilot-media.cjs')
const { createSyntheticExitVerifier, isSyntheticPilotPolicy } = require('./synthetic-pilot-policy.cjs')

// Explicit composition for ONE isolated group. The caller owns listener lifetime,
// separate database credentials, authentication, watchdog scheduling and secret delivery.
function createHostedPilotServer({ repository, controllerTransaction, workerRegistry, workerTls,
  controllerKey, verifyTermination, watchdog, storage, target, saladKey, authenticate,
  eligibleAccounts, send, syntheticOnly = false, syntheticPolicy, verifySyntheticExit }) {
  if (typeof workerRegistry?.lookup !== 'function' || typeof workerRegistry?.forInstance !== 'function' ||
      typeof authenticate !== 'function' || !Array.isArray(eligibleAccounts) ||
      eligibleAccounts.length < 1 || eligibleAccounts.length > 2 ||
      eligibleAccounts.some(account => !/^[A-Za-z0-9_-]{1,100}$/.test(account)) ||
      !['put', 'read', 'fence', 'delete', 'verifyErasure'].every(name => typeof storage?.[name] === 'function') ||
      !Number.isSafeInteger(target?.hourlyMicros) || target.hourlyMicros > 200_000) {
    throw Error('invalid_hosted_pilot_configuration')
  }
  const accounts = new Set(eligibleAccounts)
  if (syntheticOnly === true) {
    if (!isSyntheticPilotPolicy(syntheticPolicy) || !isSyntheticPilotMedia(storage, syntheticPolicy) ||
        verifyTermination !== undefined || accounts.size !== eligibleAccounts.length ||
        !syntheticPolicy.accounts.every(account => accounts.has(account)) || accounts.size !== syntheticPolicy.accounts.length ||
        !eligibleAccounts.every(account => pilotAccountsFor(authenticate)?.includes(account))) {
      throw Error('invalid_synthetic_pilot_configuration')
    }
    syntheticPolicy.assertTarget(target)
    verifyTermination = createSyntheticExitVerifier(verifySyntheticExit)
  } else if (syntheticOnly !== false || syntheticPolicy !== undefined || verifySyntheticExit !== undefined || isSyntheticPilotMedia(storage) ||
      (typeof target?.group === 'string' && target.group.startsWith('slipupclipz-cloud-desktop-synthetic-'))) {
    throw Error('invalid_synthetic_pilot_configuration')
  }
  const authority = createSaladPilotAuthority({ repository, armIsCurrent: watchdog?.armIsCurrent,
    readRetirement: watchdog?.readRetirement, watchdogPublicKey: watchdog?.watchdogPublicKey,
    resolveWorker: workerRegistry.forInstance.bind(workerRegistry) })
  const lifecycle = createIsolatedSaladProvider({ target, key: saladKey, authority, send })
  const expectedTarget = Object.freeze({ groupId: target.id, group: target.group, image: target.image })
  let service, client
  const broker = createPilotWorkerBroker({
    client: (...args) => client(...args),
    activeWorker: request => authority.activeWorker({ ...request, expectedTarget }),
    readReference: request => service.readReferenceForExecution(request),
    syntheticPolicy,
  })
  const { server, controller } = createWorkerTlsServer({
    tls: workerTls, clientKey: controllerKey, verifyTermination, pilot: broker,
    repository: createControllerRepository({ transaction: controllerTransaction, workerGenerations: true, syntheticOnly }),
    lookup: workerRegistry.lookup.bind(workerRegistry),
  })
  client = createChannel({ controller, key: controllerKey, role: 'client' })
  service = createCloudService({
    repository, authenticate: async token => {
      const identity = await authenticate(token)
      return accounts.has(identity?.subject) ? identity : null
    },
    referenceStorage: storage,
    media: createBrokerOutputMedia(storage),
    provider: createIsolatedHostedProvider({ lifecycle, broker, syntheticPolicy }),
    sharedGpu: { isolatedHostedPilot: true, maxBatchSize: 1, gpuClass: target.gpuClass,
      priority: target.priority, hourlyMicros: target.hourlyMicros, dailyBudgetMicros: 100_000,
      startupMinutes: 8, idleMinutes: 20, maximumMinutes: 30 },
  })
  return Object.freeze({ server, service, handle: createCloudHandler({ service, enabled: true }) })
}

module.exports = { createHostedPilotServer }
