# Step 5 plan: end-to-end synthetic cloud voice generation (draft for owner approval)

**Status: plan only.** Nothing is implemented, built or run. Claude prepared it on 2026-11-26 after step 4 attempt 7 proved live enrollment and mTLS.

## Goal

Prove one complete **synthetic** generation on a shared on-demand Salad RTX 3090, using the pilot's existing safety chain, from start to finish:

1. The control host creates one synthetic job: a pilot-owned fixture reference and a fixed prompt.
2. The enrolled worker pulls exactly that job over mTLS.
3. The worker runs Qwen3-TTS-12Hz-0.6B-Base with the pinned settings (temperature and subtalker_temperature 1.05, top_k 50, top_p 1.0, repetition penalty 1.05).
4. The worker returns the audio, which the control host accepts only after independent execution proof.
5. The control host stores it locally, then revokes the credential and retires the group.

**Synthetic only:** no customer audio, no production systems and no billing integration.

## What already exists (reuse, do not rebuild)

| Piece | Where | State |
|---|---|---|
| Enrollment, log attestation, operator approval, mTLS | step 4 stack | **Proven live in attempt 7** (`enrolled`, then `mtls_accepted` over TLSv1.3) |
| Worker mTLS listener with pilot routes `assignment`, `reference/<id>`, `result/<id>` (12 MB result cap, upload authorization) | `netlify/lib/cloud-ai/provider/worker-tls.cjs` | Unit and loopback tested; the step 4 control host stubs `repository.apply` |
| Synthetic pilot policy with fixture roster (owner, referenceSha256, promptDigest) | `netlify/lib/cloud-ai/synthetic-pilot-policy.cjs` | In use; step 4 passes a placeholder fixture |
| One supervised inference over approved local files, with a Python network-deny hook | `tools/gpu-smoke/worker.py`, `image_worker.py`, `generation_guard.py` | In the v4 image, and proven in earlier GPU smoke phases |
| Full AI image with model, PyTorch and CUDA | v4 `sha256:87da91fe…` (7.6 GB) | Pushed and private |
| Watchdog, heartbeat guard, retirement, receipts | supervisor and launcher | Proven live, including failure paths |

## Work items

1. **Control-host job source (Codex).** Replace the step 4 `repository.apply` stub with a one-job synthetic repository bound to the attested generation.
   - It serves the fixture reference.
   - It accepts exactly one result, through the existing upload authorization and execution-proof checks.
   - It verifies the result: WAV format, duration bounds, sha256, and bound to job, generation and lease.
   - It stores the result in the pilot's private media directory.
2. **In-container job loop (Codex).** After `mtls_accepted`, the orchestrator uses the issued certificate to:
   - fetch the assignment and the reference;
   - run `worker.py` with the pinned settings and the network-deny hook;
   - upload the result;
   - print fixed status lines only: `assigned`, `generated`, `uploaded` and timings, with no audio, keys or tokens.
3. **Supervisor success criterion (Codex).** Step 5 PASS requires that the control host independently verified the uploaded result for the bound job. Certificate issuance or expiry alone is not enough. This also closes the step 4 gap where `captured` and `credential-expired` count as PASS without proof of use.
4. **Image v5 (Claude build, owner approval).** v4's full AI layers, plus the v3 enrollment layer, plus the job loop. Built by a derivation like the slim one: deterministic, verified, Linux-checked, then pushed.
5. **No-GPU rehearsal (Claude).**
   - Extend the fake-Salad preload so that a **local CPU worker process** runs the real job loop against the real control host.
   - CPU inference may be slow; a tiny prompt is acceptable, or a stub generator flagged as rehearsal-only.
   - This exercises assignment, reference, result and verification end to end before any GPU spend.

## Owner decisions needed before implementation

- **A. Startup window for a 7.6 GB image (the main decision). Owner decision (2026-11-26): option 1, anchor at `running`. A Codex read-only design and adversarial review comes before any implementation.** The step 4 window is 16 min from Prepare. Live v4 pulls took 7–10+ min, and pending lasted about 10 min the first time a new digest was used. Options:
  1. **Recommended:** anchor the attestation and approval windows to the instance reaching `running`, not to Prepare. Download time is unbilled, and the log-evidence window stays as tight as today. This is a security-window design change and needs Codex adversarial review plus owner approval.
  2. Raise the fixed startup window to about 30 min. This is simpler, but it loosens the log-attestation window.
  3. Keep a slim enrollment-only image and load the model from a separate trusted, pinned download after enrollment. This adds a new trust path.
- **B. Result handling:** keep the generated synthetic audio locally for listening checks, or hash it and delete it.
- **C. Budget:** expected under $0.10 per attempt (about 3–6 min running at $0.200/h). The worst case is bounded by the existing deadlines.

## Unchanged production gates (still synthetic-only)

- Signed Salad workload identity (IMDS still returns 500).
- In-container process isolation (no cgroup v2).
- GPU-memory cleanup proof.

The log-attested enrollment mode and its mandatory operator approval stay synthetic-only.

## Proposed sequence

1. Owner decides A, B and C.
2. Codex implements items 1–3 under file ownership.
3. Claude reviews and runs the full suite.
4. Claude runs the no-GPU rehearsal.
5. Owner approves the image v5 build and push; Claude builds and verifies it.
6. Owner approves one live step 5 run; Claude verifies from worker logs, the control-host record and the stored result.
