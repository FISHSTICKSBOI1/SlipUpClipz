import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultConfigPath = fileURLToPath(new URL('../build/cloud-ai/production.json', import.meta.url))
const stringFields = [
  'auth0Domain',
  'clientId',
  'audience',
  'apiBaseUrl',
  'consentVersion',
  'consentText',
  'consentSha256',
]
const allowedKeys = new Set(['schemaVersion', 'enabled', ...stringFields])
const insecureUrl = /http:\/\//i
const insecureUrlError = 'Enabled config must not contain any http:// strings.'
const bareHostname = /^(?:[\p{L}\p{M}\p{N}.-]+|\[[0-9a-f:.]+\])$/iu
const httpsOrigin = /^https:\/\/[^/?#@\\\s]+\/?$/i

function validateHttpsUrl(value, field, errors) {
  let url
  try {
    url = new URL(value)
  } catch {
    errors.push(`${field} must be a valid HTTPS URL.`)
    return
  }

  if (url.protocol !== 'https:') errors.push(`${field} must use HTTPS.`)
  if (url.username || url.password) errors.push(`${field} must not contain credentials.`)

  const host = url.hostname.replace(/\.+$/, '')
  if (!host || /^(?:localhost|\[::1\])$|^127\.|\.(?:local|test)$/.test(host)) {
    errors.push(`${field} must use a production host. Local and test hosts are forbidden.`)
  }
}

export function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return ['Config must be a JSON object.']
  }

  const errors = []
  if (config.schemaVersion !== 1) errors.push('schemaVersion must be 1.')
  if (typeof config.enabled !== 'boolean') errors.push('enabled must be a boolean.')
  for (const key of Object.keys(config)) {
    if (!allowedKeys.has(key)) errors.push(`Unknown key ${JSON.stringify(key)}.`)
  }
  if (config.enabled !== true) return errors

  if (Object.values(config).some((value) => typeof value === 'string' && insecureUrl.test(value))) {
    errors.push(insecureUrlError)
  }

  const invalidFields = stringFields.filter(
    (field) => typeof config[field] !== 'string' || config[field].length === 0,
  )
  if (invalidFields.length > 0) {
    errors.push(`These fields must be non-empty strings: ${invalidFields.join(', ')}.`)
    return errors
  }

  validateHttpsUrl(config.apiBaseUrl, 'apiBaseUrl', errors)
  if (bareHostname.test(config.auth0Domain)) {
    validateHttpsUrl(`https://${config.auth0Domain}`, 'auth0Domain', errors)
  } else if (httpsOrigin.test(config.auth0Domain)) {
    validateHttpsUrl(config.auth0Domain, 'auth0Domain', errors)
  } else {
    errors.push('auth0Domain must be a bare hostname or an HTTPS origin without credentials.')
  }
  if (!/^[A-Za-z0-9_-]+$/.test(config.clientId)) {
    errors.push('clientId may contain only letters, digits, underscores, and hyphens.')
  }
  if (!/^[0-9a-f]{64}$/.test(config.consentSha256)) {
    errors.push('consentSha256 must be 64 lowercase hexadecimal characters.')
  } else {
    const expectedHash = createHash('sha256').update(Buffer.from(config.consentText, 'utf8')).digest('hex')
    if (config.consentSha256 !== expectedHash) {
      errors.push('consentSha256 does not match the SHA-256 of consentText.')
    }
  }

  return errors
}

function fail(configPath, message) {
  console.error(`[check-cloud-ai-config] ${configPath}\n  ${message}`)
  process.exit(1)
}

export function checkCloudAiConfig(configPath = defaultConfigPath) {
  let source
  try {
    source = readFileSync(configPath, 'utf8')
  } catch (error) {
    fail(configPath, `Could not read config (${error.code ?? error.message}).`)
  }

  let config
  try {
    config = JSON.parse(source)
  } catch {
    fail(configPath, 'Config must be valid JSON.')
  }

  const errors = validate(config)
  if (config?.enabled === true && !errors.includes(insecureUrlError)) {
    // Inspect every string in the file, including escaped strings and overwritten keys.
    const strings = source.match(/"(?:[^"\\]|\\.)*"/g) ?? []
    if (strings.some((literal) => insecureUrl.test(JSON.parse(literal)))) {
      errors.push(insecureUrlError)
    }
  }
  if (errors.length > 0) fail(configPath, errors.join('\n  '))
  if (config.enabled === false) console.log('Cloud AI disabled in this build')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  checkCloudAiConfig(process.argv[2])
}
