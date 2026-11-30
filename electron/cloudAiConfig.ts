import type { CloudAuthConfig } from './cloudAiAuth.ts'
import { cloudHttpsOrigin } from './cloudAiHttps.ts'

export type DesktopCloudConfig = CloudAuthConfig & {
  apiOrigin: string
  consentVersion: string
  consentText: string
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
    || !/^[a-zA-Z0-9_-]+$/.test(clientId)
    || Buffer.byteLength(JSON.stringify({ consentVersion, speakerAttestation: true })) > 1024) return null
  try {
    const issuer = cloudHttpsOrigin(domain.includes('://') ? domain : 'https://' + domain)
    const api = cloudHttpsOrigin(apiUrl)
    if ([issuer, api].some(origin => ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))) return null
    return { issuer: issuer.href, clientId, audience, apiOrigin: api.origin, consentVersion, consentText }
  } catch {
    return null
  }
}
