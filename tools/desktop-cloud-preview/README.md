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
delivery. It accepts no recordings, transcripts, or consent data from the
browser and returns the fixed eSpeak sample. Test balances reset on restart.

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
