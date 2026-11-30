import type { CloudBalance, CloudConsent, CloudJob, CloudRecoveryResult } from './cloudAiClient.ts'

export const CLOUD_AI_DOCUMENT = 'slipup-cloud://desktop/'
export const CLOUD_AI_WINDOW_FLAG = '--slipup-cloud-ai-window'

export type CloudIpcResult<T> = { ok: true; value: T } | {
  ok: false; error: string; status?: number; retryAfterMs?: number
}
export type CloudSessionView = { signedIn: boolean; consentText: string; consentVersion: string }
export type CloudDeletionView = { requestId: string; state: 'requested' | 'completed'; retained: string[] }
type Status = { action: 'session' } | { action: 'recover' | 'retry' } | { action: 'job' | 'forget'; id: string }
type Consent = { action: 'record'; speakerAttestation: true } | { action: 'revoke'; id: string } |
  { action: 'deleteData'; confirmed: true }
type Submit = { action: 'pickReference' } | { action: 'generate'; consentId: string; text: string; refText: string }

export function productionCloudAiBridge(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>) {
  function call<T>(channel: string, ...args: unknown[]) {
    return invoke(channel, ...args) as Promise<CloudIpcResult<T>>
  }
  return Object.freeze({
    signIn: () => call<null>('cloud-ai:sign-in'),
    cancelSignIn: () => call<null>('cloud-ai:sign-in', { action: 'cancel' }),
    resetSavedSignIn: () => call<null>('cloud-ai:sign-in', { action: 'resetSavedSignIn' }),
    signOut: () => call<null>('cloud-ai:sign-out'),
    status: (input: { action: 'session' }) => call<CloudSessionView>('cloud-ai:status', input),
    recover: (retry: boolean) => call<CloudRecoveryResult>('cloud-ai:status', { action: retry ? 'retry' : 'recover' } satisfies Status),
    job: (id: string) => call<CloudJob>('cloud-ai:status', { action: 'job', id } satisfies Status),
    forget: (id: string) => call<null>('cloud-ai:status', { action: 'forget', id } satisfies Status),
    balance: () => call<CloudBalance>('cloud-ai:balance'),
    consent: (input: { action: 'record'; speakerAttestation: true }) => call<CloudConsent>('cloud-ai:consent', input),
    revokeConsent: (id: string) => call<null>('cloud-ai:consent', { action: 'revoke', id } satisfies Consent),
    deleteAccountData: (input: { action: 'deleteData'; confirmed: true }) =>
      call<CloudDeletionView>('cloud-ai:consent', input),
    pickReference: () => call<{ name: string } | null>('cloud-ai:submit', { action: 'pickReference' } satisfies Submit),
    submit: (input: { consentId: string; text: string; refText: string }) =>
      call<CloudJob>('cloud-ai:submit', { ...input, action: 'generate' } satisfies Submit),
    cancel: (id: string) => call<CloudJob>('cloud-ai:cancel', id),
    audio: (id: string) => call<Uint8Array>('cloud-ai:audio', id),
  })
}

export type ProductionCloudAiBridge = ReturnType<typeof productionCloudAiBridge>

// Intended for a separate context-isolated preload. No generic invoke or tokens.
export function cloudAiBridge(invoke: (channel: string, ...args: unknown[]) => Promise<unknown>) {
  return Object.freeze({
    balance: () => invoke('cloud-ai:balance'),
    requestCapacity: () => invoke('cloud-ai:request-capacity'),
    capacityStatus: () => invoke('cloud-ai:capacity-status'),
    submit: (input: { consent: boolean; audioWav: Uint8Array; text: string; refText: string }) =>
      invoke('cloud-ai:submit', input),
    recover: () => invoke('cloud-ai:recover'),
    retryUnconfirmed: () => invoke('cloud-ai:retry-unconfirmed'),
    status: (id: string) => invoke('cloud-ai:status', id),
    cancel: (id: string) => invoke('cloud-ai:cancel', id),
    audio: (id: string) => invoke('cloud-ai:audio', id),
    forgetCompleted: (id: string) => invoke('cloud-ai:forget-completed', id),
  })
}
