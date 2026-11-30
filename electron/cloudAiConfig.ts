import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CloudAuthConfig } from './cloudAiAuth.ts'
import { cloudHttpsOrigin } from './cloudAiHttps.ts'

export type DesktopCloudConfig = CloudAuthConfig & {
  apiOrigin: string
  consentVersion: string
  consentText: string
}

export type CloudConfigFailureReason = 'config_missing' | 'config_invalid' | 'consent_hash_mismatch' | 'disabled'

type CloudConfigResult =
  | { config: DesktopCloudConfig; reason: null }
  | { config: null; reason: CloudConfigFailureReason | null }

const clientIdPattern = /^[a-zA-Z0-9_-]+$/
const loopbackHosts = ['127.0.0.1', 'localhost', '[::1]']
const productionKeys = new Set([
  'schemaVersion', 'enabled', 'auth0Domain', 'clientId', 'audience', 'apiBaseUrl',
  'consentVersion', 'consentSha256', 'consentText',
])
const invalidConfig = { config: null, reason: 'config_invalid' } as const
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function consentVersionFits(consentVersion: string) {
  return Buffer.byteLength(JSON.stringify({ consentVersion, speakerAttestation: true })) <= 1024
}

export function readDesktopCloudConfig(env: NodeJS.ProcessEnv): DesktopCloudConfig | null {
  if (env.SLIPUP_CLOUD_AI_ENABLED !== 'true') return null
  const domain = env.SLIPUP_CLOUD_AI_AUTH0_DOMAIN?.trim()
  const clientId = env.SLIPUP_CLOUD_AI_AUTH0_CLIENT_ID?.trim()
  const audience = env.SLIPUP_CLOUD_AI_AUTH0_AUDIENCE?.trim()
  const apiUrl = env.SLIPUP_CLOUD_AI_API_BASE_URL?.trim()
  const consentVersion = env.SLIPUP_CLOUD_AI_CONSENT_VERSION?.trim()
  const consentText = env.SLIPUP_CLOUD_AI_CONSENT_TEXT?.trim()
  if (!domain || !clientId || !audience || !apiUrl || !consentVersion || !consentText
    || !clientIdPattern.test(clientId) || !consentVersionFits(consentVersion)) return null
  try {
    const issuer = cloudHttpsOrigin(domain.includes('://') ? domain : 'https://' + domain)
    const api = cloudHttpsOrigin(apiUrl)
    if ([issuer, api].some(origin => loopbackHosts.includes(origin.hostname))) return null
    return { issuer: issuer.href, clientId, audience, apiOrigin: api.origin, consentVersion, consentText }
  } catch {
    return null
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isLoopback(hostname: string) {
  const host = hostname.replace(/\.$/, '')
  return loopbackHosts.includes(host) || host.endsWith('.localhost')
    || /^127(?:\.\d{1,3}){3}$/.test(host) || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host)
}

function readPackagedCloudConfig(appRoot: string): CloudConfigResult {
  let input: unknown
  try {
    input = JSON.parse(utf8.decode(readFileSync(join(appRoot, 'build/cloud-ai/production.json'))))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { config: null, reason: 'config_missing' } : invalidConfig
  }

  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !productionKeys.has(key))) return invalidConfig
  const { schemaVersion, enabled, auth0Domain, clientId, audience, apiBaseUrl, consentVersion,
    consentSha256, consentText } = input as Record<string, unknown>
  if (schemaVersion !== 1 || typeof enabled !== 'boolean') return invalidConfig
  if (!enabled) return { config: null, reason: 'disabled' }

  if (!isNonBlankString(auth0Domain) || !isNonBlankString(clientId)
    || !clientIdPattern.test(clientId) || !isNonBlankString(audience) || !isNonBlankString(apiBaseUrl)
    || !isNonBlankString(consentVersion) || !consentVersionFits(consentVersion)
    || typeof consentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(consentSha256)
    || typeof consentText !== 'string' || consentText.length === 0) return invalidConfig

  if (auth0Domain.length > 253 || auth0Domain.split('.').some(label =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return invalidConfig
  try {
    const issuerUrl = `https://${auth0Domain.toLowerCase()}/`
    const issuer = cloudHttpsOrigin(issuerUrl)
    const api = cloudHttpsOrigin(apiBaseUrl)
    if (issuer.href !== issuerUrl || isLoopback(issuer.hostname) || isLoopback(api.hostname)) return invalidConfig

    if (createHash('sha256').update(consentText, 'utf8').digest('hex') !== consentSha256) {
      return { config: null, reason: 'consent_hash_mismatch' }
    }
    return { config: { issuer: issuer.href, clientId, audience, apiOrigin: api.origin, consentVersion, consentText }, reason: null }
  } catch {
    return invalidConfig
  }
}

export function loadDesktopCloudConfig({ isPackaged, appRoot, env }: {
  isPackaged: boolean
  appRoot: string
  env: NodeJS.ProcessEnv
}): CloudConfigResult {
  if (isPackaged) return readPackagedCloudConfig(appRoot)
  const config = readDesktopCloudConfig(env)
  return config ? { config, reason: null } : { config: null, reason: null }
}
