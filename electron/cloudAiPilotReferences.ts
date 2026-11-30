import { createHash } from 'node:crypto'
import { CloudDesktopError, type CloudRequest, type CloudSession, type ReferenceGrant } from './cloudAiClient.ts'

type FixturePermission = { account: string; consentId: string; sha256: string; requestDigest: string }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const digest = /^[0-9a-f]{64}$/

// Main-process pilot only. The backend still verifies consent and object ownership.
// The approved synthetic fixture and consent IDs come from private operator configuration.
export function createCloudAiPilotReferencePorts(request: (input: CloudRequest) => Promise<Response>,
  fixtures: readonly FixturePermission[]) {
  if (!fixtures.length || fixtures.length > 2 || fixtures.some(item =>
    !/^[A-Za-z0-9_-]{1,100}$/.test(item.account) || !/^[A-Za-z0-9_-]{1,100}$/.test(item.consentId)
      || !digest.test(item.sha256) || !digest.test(item.requestDigest))) throw new CloudDesktopError('invalid_pilot_fixture')
  const permitted = fixtures.map(item => ({ ...item }))
  async function send(session: CloudSession, signal: AbortSignal, method: CloudRequest['method'],
    path: string, body?: CloudRequest['body']) {
    const response = await request({ path, method, body, signal, headers: { authorization: 'Bearer ' + session.token } })
    if (!response.ok) {
      await response.body?.cancel()
      throw new CloudDesktopError('verified_permission_required', response.status)
    }
    const reader = response.body?.getReader()
    if (!reader) throw new CloudDesktopError('invalid_response')
    const chunks: Uint8Array[] = []
    let length = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.byteLength
        if (length > 4096) throw new CloudDesktopError('invalid_response')
        chunks.push(value)
      }
      return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
    } finally { await reader.cancel() }
  }
  function path(grant: ReferenceGrant) {
    if (!uuid.test(grant.referenceId)) throw new CloudDesktopError('invalid_identifier')
    return '/cloud-ai/references/' + grant.referenceId
  }
  return Object.freeze({
    async authorizeReference(session: CloudSession, sha256: string, signal: AbortSignal,
      { text, refText }: { text: string; refText: string }): Promise<ReferenceGrant> {
      const requestDigest = createHash('sha256').update(JSON.stringify([text, refText])).digest('hex')
      const fixture = permitted.find(item => item.account === session.account &&
        item.sha256 === sha256 && item.requestDigest === requestDigest)
      if (!fixture) throw new CloudDesktopError('verified_permission_required')
      const grant = await send(session, signal, 'POST', '/cloud-ai/references',
        JSON.stringify({ consentId: fixture.consentId, sha256, requestDigest }))
      if (!grant || grant.consentId !== fixture.consentId || grant.sha256 !== fixture.sha256
        || !uuid.test(grant.referenceId) || !Number.isSafeInteger(grant.expiresAt)) throw new CloudDesktopError('invalid_response')
      return grant
    },
    async stageReference(session: CloudSession, grant: ReferenceGrant, audio: Uint8Array, signal: AbortSignal) {
      const reply = await send(session, signal, 'POST', path(grant), audio)
      if (reply?.staged !== true) throw new CloudDesktopError('invalid_response')
    },
    async releaseUnclaimed(session: CloudSession, grant: ReferenceGrant, signal: AbortSignal) {
      const reply = await send(session, signal, 'DELETE', path(grant))
      if (reply?.released !== true) throw new CloudDesktopError('invalid_response')
    },
  })
}
