import { createPrivateKey, sign, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { CloudAccess } from './cloudAiClient.ts'

const issuer = 'urn:slipupclipz:cloud-ai:local'
const audience = 'urn:slipupclipz:cloud-ai:dev'
const account = 'dev|desktop'
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

export function loadCloudAiDevSession(isPackaged: boolean, env: NodeJS.ProcessEnv) {
  if (isPackaged !== false || env.SLIPUP_CLOUD_AI_DEV_SESSION !== '1') return null
  try {
    const { baseUrl, caPath, tokenKeyPath } = JSON.parse(env.SLIPUP_CLOUD_DESKTOP_DEV_READY ?? '')
    if (typeof baseUrl !== 'string' || !/^https:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(baseUrl)
      || !new URL(baseUrl).port || typeof caPath !== 'string' || !isAbsolute(caPath)
      || typeof tokenKeyPath !== 'string' || !isAbsolute(tokenKeyPath)) throw new Error()
    const apiOrigin = new URL(baseUrl).origin
    const ca = new X509Certificate(readFileSync(caPath))
    if (!ca.ca) throw new Error()
    const bundle = JSON.parse(readFileSync(tokenKeyPath, 'utf8'))
    if (bundle.issuer !== issuer || bundle.privateKey?.kty !== 'EC' || bundle.privateKey.crv !== 'P-256') throw new Error()
    const key = createPrivateKey({ key: bundle.privateKey, format: 'jwk' })
    let lifetime = new AbortController()
    let access: CloudAccess | null = null
    function mint() {
      const iat = Math.floor(Date.now() / 1000)
      const exp = iat + 900
      const input = encode({ alg: 'ES256', typ: 'JWT' }) + '.' + encode({
        iss: issuer, aud: audience, sub: account, iat, nbf: iat, exp, scope: 'cloud-ai:generate',
      })
      const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
      return { token: input + '.' + signature.toString('base64url'), account, expiresAt: exp * 1000, signal: lifetime.signal }
    }
    function stop() {
      lifetime.abort()
      access = null
    }
    access = mint()
    return {
      config: { issuer, audience, clientId: 'local-dev-desktop', apiOrigin, consentVersion: 'dev-v1.4',
        consentText: 'Local development only. Use the synthetic WAV supplied by the dev server.' },
      ca: ca.toString(),
      createAuth(clearReference: () => void) {
        const signOut = async () => { stop(); clearReference() }
        return {
          async session() {
            if (access && access.expiresAt <= Date.now() + 30_000) access = mint()
            return access
          },
          async signIn() { lifetime.abort(); lifetime = new AbortController(); access = mint(); clearReference() },
          async refresh(previous: CloudAccess) {
            if (previous.signal.aborted) return previous
            return access = mint()
          },
          invalidate(rejected: CloudAccess) { if (access === rejected) void signOut() },
          signOut, resetSavedSignIn: signOut, cancelSignIn: async () => {}, stop,
        }
      },
    }
  } catch {
    throw new Error('cloud_dev_session_invalid')
  }
}
