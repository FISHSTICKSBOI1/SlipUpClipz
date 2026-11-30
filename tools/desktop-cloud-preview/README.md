# Offline desktop Cloud AI preview

From the repository root, run:

```powershell
node node_modules/vite/bin/vite.js --config tools/desktop-cloud-preview/vite.config.mjs
```

Open <http://127.0.0.1:5178/tools/desktop-cloud-preview/>. This uses the real AI Clone
dialog with a synthetic clip in an isolated browser profile. Local AI opens by
default. The mock Local bridge exercises transcription, variations and the save
callback. Cloud AI uses the existing Cloud handler and test-only in-memory
fixtures. It simulates admission, a credit hold, cancellation, capture, and WAV
delivery. The Cloud panel requires a separate opt-in before submitting a
bodyless request. The browser cannot supply audio, transcripts, or consent
evidence. The server supplies the fixed eSpeak sample and test-only consent
grant. Test balances reset on restart.

The preview is available only through this separate development entry. The
Electron app does not inject the simulation client. The normal desktop build
strips the development branch. Existing Pro and Store rules still apply.

```powershell
node --test tests/cloud-ai/desktop-preview.test.cjs
node tools/desktop-cloud-preview/browser-test.cjs '<path to an installed Playwright package>'
```

The browser check exercises the dialog with deterministic responses and tests the
localhost HTTP flow separately. It blocks external network requests. This
preview requires the Cloud AI foundation and synthetic fixture already in the
current worktree.

Production integration still needs an approved Electron entry, server-authenticated
accounts, verified consent, and private reference upload and cleanup. The real GPU
benchmark will establish output quality, latency, reliability and cost before
setting credit pricing or customer-facing progress expectations.

## Privileged client contract

`electron/cloudAiClient.ts` is exercised with injected ports in the preview and
tests. It has no live endpoint, IPC registration or session issuer. The client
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
entry. The browser preview still uses its independent development bridge.
The tests use mocked IPC events. A real isolated Electron preload and renderer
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
recoverable until it is explicitly dismissed. The current browser preview
still keeps its own short-lived simulated state.

Before enabling a real integration, define retention and recovery for expired
or permanently unresolved journals and safe cleanup of abandoned encrypted
temporary files. Server-side consent must bind the verified speaker and
authorization scope to the immutable reference hash and recheck it before
generation and delivery. Private upload storage must verify the account,
bytes, limits and expiry, and atomically distinguish claimed references from
abandoned ones. Fence pending writes before deletion, retry cleanup durably,
and use storage expiry as a backstop. A crash between staging audio and
journaling the job still depends on server-side abandoned-upload cleanup.
