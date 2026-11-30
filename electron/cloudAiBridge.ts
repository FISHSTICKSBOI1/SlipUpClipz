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
