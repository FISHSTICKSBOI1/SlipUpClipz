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

Production integration still needs main-process transport, server-authenticated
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
Production also needs trusted HTTPS endpoint configuration with redirects
disabled, narrow sender-checked IPC, and durable same-key recovery. This preview
retries a lost response once with the original body and key. A second ambiguous
result blocks further submissions for the client instance and leaves cleanup
to the server. This in-memory block does not survive a restart.
