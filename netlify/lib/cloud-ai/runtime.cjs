'use strict'

const { loadProductionDatabaseConfig } = require('./database-config.cjs')
const { createPostgresRepository } = require('./pg/repository.cjs')
const { createCloudService, CloudError } = require('./service.cjs')
const { createVerifiedCloudHandler } = require('./http.cjs')
const { createBrokerOutputMedia } = require('./private-audio.cjs')
const { createUnavailableProvider } = require('./provider/capabilities.cjs')

class CloudAiConfigError extends Error {
  constructor() {
    super('Cloud AI configuration is invalid or unavailable.')
    this.name = 'CloudAiConfigError'
    this.code = 'cloud_ai_config_invalid'
  }
}

function createCloudAiRuntimeFromEnv(env = process.env) {
  let runtime, closed = false, closing
  function initialize() {
    if (closed) throw new CloudError('cloud_unavailable', 503)
    if (runtime) return runtime
    let config, key
    try {
      config = loadProductionDatabaseConfig('runtime', { env })
      const encoded = env.CLOUD_AI_MEDIA_KEY
      if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new CloudAiConfigError()
      key = Buffer.from(encoded, 'base64')
      if (key.length !== 32 || key.toString('base64') !== encoded) throw new CloudAiConfigError()
    } catch {
      key?.fill(0)
      throw new CloudAiConfigError()
    }
    let repository
    try {
      repository = createPostgresRepository({ config, mediaKey: key, privateReferences: true })
    } finally { key.fill(0) }
    const service = createCloudService({
      repository,
      referenceStorage: repository.privateAudio,
      media: createBrokerOutputMedia(repository.privateAudio),
      provider: createUnavailableProvider(() => { throw new CloudError('capacity_unavailable', 503) }),
    })
    runtime = { repository, service, handle: createVerifiedCloudHandler({ service, enabled: true }) }
    return runtime
  }

  let nextSweepAt = 0, sweeping
  return Object.freeze({
    async handleCloudAi(event, identity) {
      const { handle, service } = initialize()
      const response = await handle(event, identity)
      if (response.statusCode >= 200 && response.statusCode < 300) {
        const release = event.httpMethod === 'DELETE' &&
          (event.path === '/cloud-ai/account/data' || event.path.startsWith('/cloud-ai/references/') ||
            event.path.startsWith('/cloud-ai/consents/'))
        if (release || Date.now() >= nextSweepAt) {
          if (!sweeping) {
            nextSweepAt = Date.now() + 60000
            // The durable sweep is also safe to retry if this invocation ends early.
            sweeping = service.sweep().catch(() => {}).finally(() => { sweeping = undefined })
          }
          await sweeping
        }
      }
      return response
    },
    async resolveAccount(subject) { return initialize().repository.resolveAccount(subject) },
    close() {
      closed = true
      return closing ??= (async () => {
        await sweeping
        await runtime?.repository.close()
      })()
    },
  })
}

module.exports = { createCloudAiRuntimeFromEnv, CloudAiConfigError }
