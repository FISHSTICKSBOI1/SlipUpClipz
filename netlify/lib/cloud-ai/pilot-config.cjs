'use strict'

const { readFileSync } = require('node:fs')
const { isAbsolute, join } = require('node:path')

const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const slug = /^[a-z0-9][a-z0-9-]{0,62}$/
const patterns = {
  tunnelId: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,
  workerHost: hostname,
  enrollHost: hostname,
  auth0Tenant: /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.auth0\.com$/,
  auth0Audience: /^[!-~]{1,256}$/,
  auth0Connection: /^[a-zA-Z0-9_-]{1,128}$/,
  saladOrganization: slug,
  saladProject: slug,
  imageRepository: /^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  registryUsername: /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/,
}

class PilotConfigError extends Error {}

let config
function pilotSetting(name) {
  if (!config) {
    const path = process.env.SLIPUP_PILOT_CONFIG ||
      (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'SlipUpClipzDev', 'cloud-ai-pilot-control', 'pilot-config.json'))
    if (!path || !isAbsolute(path)) throw new PilotConfigError('Pilot configuration requires an absolute SLIPUP_PILOT_CONFIG path')
    try {
      config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw new PilotConfigError('Cannot read pilot configuration. Create a private pilot-config.json from pilot-config.example.json')
    }
  }
  const value = config?.[name]
  const pattern = Object.hasOwn(patterns, name) && patterns[name]
  if (typeof value !== 'string' || value !== value.trim() || !pattern || !pattern.test(value)) {
    throw new PilotConfigError('Invalid pilot configuration field: ' + name)
  }
  return value
}

function pilotImage(digest) {
  return pilotSetting('imageRepository') + '@' + digest
}

function isPilotImage(image) {
  const prefix = pilotSetting('imageRepository') + '@sha256:'
  return typeof image === 'string' && image.startsWith(prefix) &&
    /^[0-9a-f]{64}$/.test(image.slice(prefix.length)) && image.length === prefix.length + 64
}

module.exports = { PilotConfigError, pilotSetting, pilotImage, isPilotImage }

if (require.main === module) {
  try {
    console.log(pilotSetting(process.argv[2]))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
