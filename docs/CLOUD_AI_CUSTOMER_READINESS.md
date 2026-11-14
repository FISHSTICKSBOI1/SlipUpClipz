# Cloud AI customer readiness

Production activation remains disabled. The RTX 4090 smoke test established
inference feasibility and retrieved a valid WAV. Local/cloud quality parity
and the listening preference for the longer reference are operator observations.
No new personal recordings are needed for infrastructure validation.

## Baseline

The development worktree is `codex/desktop-cloud-ai-preview`, with
`46f20ac1` as the baseline before this checkpoint.
Committed code includes the desktop preview, restricted IPC, HTTPS transport,
encrypted restart recovery, PostgreSQL ledger, and private-reference contracts.
Migration 002 is tracked. This checkpoint includes the simulation controller,
smoke runner and their relevant source and tests. The pre-existing
controller database repository, migration wrapper and long-running durability
harness remain outside this checkpoint. Audio, runtime bundles, keys, caches,
and unrelated Store packaging changes remain outside the checkpoint. Website
worktrees and release branches are independent.

## Migration 003

The corrected SQL uses database time after acquiring the relevant locks and
rejects NULL, mismatched upload identities, invalid media metadata and grants
beyond five minutes or consent expiry. New jobs using scoped consent must use
the corresponding private reference and commit the exact approved text/transcript
digest. Historical legacy rows remain readable. Runtime cannot acknowledge
reference erasure. The separate function stays revoked until a dedicated cleanup
identity and storage broker are configured. Only that trusted broker should call
the function after checking the write fence, all versions and unfinished uploads.

`tests/cloud-ai/migration-003-security.sql` runs as a synthetic rollback-only
fixture in a disposable PostgreSQL cluster. It exercises populated 001/002,
rollback and reapplication, direct SQL under the runtime and cleanup roles,
expiry, NULLs, legacy bypass, and exact text binding. The companion
`tests/cloud-ai/migration-003-concurrency.cjs <port> <data-directory>`
checks history and uses independent PostgreSQL sessions to exercise duplicate
finalization and revocation or expiry during lock waits. Run with `psql -X -f` only
against a separately initialized temporary loopback cluster after checking its
data directory with `SHOW data_directory`. Do not point it at any existing
database. PostgreSQL 17.11 passed both fixtures. Still required before
application: production-role and cutover review, concurrent claim/cancellation
with the selected broker, and a separately reviewed application command. The
existing migration runner still excludes 003.

## Worker image

In PowerShell, choose a fresh path for the staging context. This reads the
reviewed archives and copies only runtime dependencies, model weights and
reviewed source:

```powershell
$context = Join-Path $env:TEMP ('slipupclipz-qwen-' + [guid]::NewGuid().ToString('N'))
& ./ai/.venv/Scripts/python.exe -B tools/gpu-smoke/stage_worker_image.py 'D:/SlipUpClipz-GPU-Validation' $context
docker buildx build --platform linux/amd64 --load --tag slipupclipz-qwen:local $context
docker image inspect slipupclipz-qwen:local --format '{{.Id}} {{.Size}}'
docker run --rm --network none slipupclipz-qwen:local --check
```

The staged context measured 6,348,844,633 bytes. Image size and registry digest
require an actual build and export. Record the selected platform's OCI manifest
digest and compressed layer sizes before any pilot. The image separates runtime,
weights, and source. The wheelhouse is a build mount, the installed dependency
inventory ships with the worker, and the worker runs as UID 10001. The generated
`.dockerignore` denies everything outside the staging allowlist. Install and
build validation run without network access after the base is resolved. Record
the BuildKit version alongside the image digest.

Windows 11 Home build 26200 and WSL 2.5.10 were observed. The validation distro
is Linux x86-64 and LanmanServer was running with automatic startup. No Docker,
Podman, Buildah or BuildKit CLI was found. At inspection C: had 13.6 GiB free
and D: had 38.0 GiB. If approved, use Docker Desktop per-user mode with the
WSL2 backend and put its disk image on D:. Keep Linux containers and only
enable distro integration if needed. Stop for review if the installer requests
elevation or a host configuration change. An existing rootless Linux builder
could also be used, but this machine has none and compatibility with the
BuildKit mount syntax would need verification. WSL reported a sandbox-observed
network fallback, so verify base-image connectivity under the normal user
session before assuming the build can pull prerequisites.
[Docker installation](https://docs.docker.com/desktop/setup/install/windows-install/)

The subprocess reads a bounded JSON assignment from stdin and a canonical
reference from a fixed mount. It emits an output checksum after successful
generation. A trusted supervisor must authenticate assignments, enforce consent
and deadlines, stage the mounts, verify the output independently, and check
process exit before issuing a durable receipt. The current subprocess loads
once per invocation. Load-once worker reuse and a listener for authenticated
assignments require supervisor integration. Cancellation must terminate the
process/container and verify exit, including child processes. The Python audit
hook adds defense in depth. Deployment requires an independently verified OS
network boundary.

## Hosting and release gates

Use RunPod custom Secure Cloud Pods for a separately approved synthetic image
startup check with verified termination. RunPod lists $0.89/hour for an RTX
4090 Pod before storage and $1.34/hour equivalent for the Serverless RTX 4090
listing. Serverless Flex scales to zero and bills startup, execution and idle
timeout. RunPod documents that image pulls normally happen before billed
worker startup. Measure user-visible latency separately. Queue cancellation
and resource deletion are insufficient evidence for per-execution permanent
fencing. [RunPod prices](https://www.runpod.io/pricing) ·
[Serverless billing](https://docs.runpod.io/serverless/pricing)

For customer or personal media, use a verified runtime with GPU access and
network-none inference, read-only mounts from a trusted supervisor, bounded
output, no host sockets, and private ephemeral audio. Prove CUDA allocation,
child-process egress denial, cancellation/fencing, and storage retention and
cleanup with synthetic data first. Keep the current provider simulator separate
from customer endpoints.
[Docker network isolation](https://docs.docker.com/engine/network/drivers/none/)

Release order is isolated SQL and storage testing, approved synthetic container
validation, verified provider integration, internal workflow with test billing,
invite-only consented pilot, and then public feature-flag activation. Emergency
rollback disables admission and new credit purchases while preserving account
balances, reconciliation, and erasure processing. Preserve Local AI and
separate desktop website and Store version checks. No production Stripe or
Netlify changes are needed for the current milestone.

At the observed Pod rate of $0.8942/hour, 8.98 seconds is about $0.0022 of
inference-only compute. The complete smoke run cost an estimated $0.58 and
included 36.3 minutes of transfers. To model production demand, calculate total
billed startup, inference, idle, failures, retries, and storage per valid
output. Add payment fees per purchase and allocate support and refunds over
redeemed credits. Use a full-redemption scenario for nonexpiring balances.
Customer price points and real-provider operating margins remain open.
