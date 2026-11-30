# Step 6 desktop Cloud AI preview

For v1.6 API integration, use the [local dev backend](cloud-ai-dev-server/README.md).
The packaged Electron preview supports Step 6 with a loopback session and pinned CA.
From the repository root, run:

```powershell
node tools/desktop-cloud-preview/packaged-smoke.cjs step6 '<session file>' '<CA file>'
```

To run the automated packaged Step 6 rehearsal, set `SLIPUP_CLOUD_TEST_PG_BIN`
and `CLOUD_AI_TEST_OPENSSL`, then run `node --test tests/cloud-ai/step6-rehearsal.test.cjs`.

Production integration still needs an approved Electron entry, server-authenticated
accounts, verified consent, and private reference upload and cleanup. The real GPU
benchmark will establish output quality, latency, reliability and cost before
setting credit pricing or customer-facing progress expectations.

## Privileged client contract

`electron/cloudAiClient.ts` is exercised with injected ports in tests.
It has no live endpoint, IPC registration or session issuer. The client
keeps the bearer in the privileged process, requires a separate explicit upload
opt-in, validates canonical 24 kHz mono PCM16 WAV bytes within the existing
0.8–7-second reference window, and checks that a trusted consent grant binds
the exact audio digest. It sends the existing reference and consent IDs to the
job API and leaves reservation, capture, and release to the backend.

Before deployment, the media adapter must bind grant issuance and upload to
the authenticated account, verify bytes and consent server-side, and atomically
release only unclaimed references. It must fence late writes and expire
abandoned uploads even after a process crash or timeout. A local checkbox is
only upload authorization. It supplies no proof of the speaker's permission.
## Offline HTTPS, IPC, and restart recovery

`electron/cloudAiHttps.ts` accepts a trusted HTTPS origin from main-process
configuration and sends only the existing balance and job operations. It
validates TLS and never follows redirects. The loopback tests use a disposable
test certificate, authenticated backend fixtures, and synthetic WAVs.

`electron/cloudAiIpc.ts` and `electron/cloudAiBridge.ts` provide an opt-in
registration and narrow preload surface. They check the expected main window,
top frame, and exact document URL (ignoring the hash route), reject extra input
fields and suppress results if the frame is no longer trusted. No channel is
registered by default. Neither factory is wired into the shipping Electron
entry. The tests use mocked IPC events. A real isolated Electron preload and renderer
security review remain required. A compromised script within the trusted top
document could still invoke the exposed methods.

`electron/cloudAiRecovery.ts` stores one encrypted submission per authenticated
account in a private app directory. The main process must derive the account
from a trusted session issuer, use OS-backed Electron safeStorage, and maintain
the single-instance guarantee. Test encryption uses an injected AES-GCM
adapter. Journals contain the exact job body (including private text and
transcript), job ID and cancellation intent, with no bearer or WAV bytes.
Journal writes flush and replace the file before an admission request or
cancellation. Missing encryption, a corrupt journal, and an unresolved entry
block new submissions. A normal crash or restart is covered by the journal.
Disk loss, rollback or concurrent main processes are outside this contract.

Recovery first requires an active session for the original account. For a
known job it reads status or repeats a recorded cancellation. With an unknown
job ID it makes no request until an explicit retry. That retry uses the exact
stored key and body without re-uploading audio. Because the backend has no
read-only lookup by idempotency key, an explicit retry may admit the original
request if it never reached the server and its consent remains valid. An
unresolved retry is retained for reconciliation. A completed result stays
recoverable until it is explicitly dismissed.

Before enabling a real integration, define retention and recovery for expired
or permanently unresolved journals and safe cleanup of abandoned encrypted
temporary files. Server-side consent must bind the verified speaker and
authorization scope to the immutable reference hash and recheck it before
generation and delivery. Private upload storage must verify the account,
bytes, limits and expiry, and atomically distinguish claimed references from
abandoned ones. Fence pending writes before deletion, retry cleanup durably,
and use storage expiry as a backstop. A crash between staging audio and
journaling the job still depends on server-side abandoned-upload cleanup.
