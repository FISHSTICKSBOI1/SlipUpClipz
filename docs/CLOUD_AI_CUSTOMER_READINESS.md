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
controller migration wrapper and long-running durability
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

### Local Docker build result

Docker Desktop 4.99.0 installed per-user from Docker's signed installer. The
installer SHA-256 matched Docker's release checksum. Engine 29.9.3 and
BuildKit 0.34.2 started on WSL2 using the new Docker data disk on D:.

The original image check failed during imports under an unnamed UID. Adding a
named unprivileged account fixed the check. BuildKit verified the pinned model
files and imported the locked runtime under UID 10001 with networking disabled.
The image manifest was `sha256:cd1e5fb1a5259426772ea88bee853f7d0a46ee131e7bc4297fdc02ccc35093d0`.
Docker reported 7,534,455,995 bytes and local index
`sha256:c4ba7909f7e6e5ece6388a900e3c7a65e52181c7dce4e46a475a45d89f95a4fa`.
The index includes the build attestation. No registry or standalone archive was
used.

The final unpack did not finish. D: ran low on space, WSL logged disk I/O
errors, and Docker could not reopen its data device after a Docker-only restart.
The validation attempt timed out at container startup. CUDA, inference, egress
and normal shutdown still need a successful local run. Reclaim additional disk
headroom and obtain approval for a WSL-wide restart before attempting recovery.
Preserve the existing Docker data disk and original pinned archives.

### Docker recovery handoff

With Docker and WSL stopped, recheck actual host free space using
`[IO.DriveInfo]::new('D').AvailableFreeSpace / 1GB`. At least 20 GiB is
the preferred headroom for a single controlled recovery attempt. Stop if
Windows reports recurring storage faults or the host volume approaches full
again. Start Docker Desktop normally and use the `desktop-linux` context.

1. Run `docker --context desktop-linux version`, then
   `docker --context desktop-linux image ls --tree` and
   `docker --context desktop-linux buildx du`. Confirm the existing image
   digest and preserve the cache.
2. Run the synthetic validator against the existing local tag with an unused
   output directory on D:. It uses `--pull=never`.

   ```powershell
   $cli = Join-Path $env:LOCALAPPDATA 'Programs/DockerDesktop/resources/bin/docker.exe'
   $output = 'D:/SlipUpClipz-Qwen-Container-Recovery-' + [guid]::NewGuid().ToString('N')
   & ./ai/.venv/Scripts/python.exe -B tools/gpu-smoke/validate_worker_container.py slipupclipz-qwen:a4c78cf4-local1 $output --docker $cli --gpu
   ```

3. Monitor host free space and Docker's WSL kernel errors during first
   startup. If extraction repeats the incomplete-deflate error with healthy
   storage and headroom, stop. The manifest can remain readable even when
   a compressed layer is damaged. No standalone OCI archive exists for
   re-import. Review a targeted rebuild from verified inputs and usable cache
   before approving further large writes.

Once Docker responds, run the synthetic-only validator with a fresh output
directory. It checks the loaded image, independently verifies the generated
WAV, and uses exact-name cleanup for its own test containers.

## Worker identity and settlement contract

Production transport should authenticate the supervisor with short-lived
workload credentials. Bind requests to job ID, execution ID, controller epoch,
worker identity, profile digest, input digest and deadline. The supervisor
checks current authorization before retrieving the exact private object.
Credentials belong to the supervisor and storage broker. The inference
subprocess receives only validated inputs and a writable scratch mount.

Persist the terminal execution receipt under the controller's existing
execution identity after verifying process exit and fencing further starts.
The receipt should include outcome and, on success, the independently computed
WAV hash. Treat a lost response, expired lease or provider cancel acknowledgement
as uncertain until the controller obtains trustworthy termination evidence.
The existing simulation now enforces the stored output digest at write
admission, including after a conflicting replay. A production signing or
identity provider and a durable supervisor remain to be implemented.

The controller now also accepts an injected worker credential verifier for
offline testing. Its verified principal must match the worker ID in the
request and the recorded owner of any assigned execution. Request expiry
cannot exceed credential expiry. Bind the verifier to the authenticated
transport peer. Keep simulation receipts in the simulation trust domain.
Cursor's UI and rewards integration should consume the existing customer job
and balance interfaces. Worker credentials, receipts and storage writes stay
within the backend.

The offline supervisor uses the same controller, checks the assignment
fingerprint and pinned profile, and requires a committed start acknowledgement
for the assigned worker and epoch before launch. It reads and hashes the
authorized reference and validates the generated WAV before finishing.
Termination evidence must come from a trusted runtime that confirms process
tree exit and seals the epoch against delayed launches. Recovery reads the
existing receipt or fences the existing process and finishes it as failed.
It never launches a second process. Without proof, the execution stays occupied.
A lost finish response can recover a verified result during the same
supervisor invocation. After a crash, recovery returns the receipt alone.
Real runtime fencing, transport authentication, and durable output recovery
still require integration. Keep the simulation receipt and bridge offline.

The disposable PostgreSQL fixture runs the supervisor in child processes.
It exits a child after the controller commits start, observes occupancy from
another connection, and starts replacement processes to verify uncertain
termination and terminal receipt replay. The controller stores worker identity,
epoch, fingerprint and receipt in the existing 002 tables. The test uses
synthetic workload credentials and simulated process-exit evidence.

When configured, the independent termination verifier must match job,
execution, authenticated worker, epoch, outcome and result hash. A worker
assertion alone cannot satisfy that check. The Qwen launcher adapter accepts
the existing JSON stdin contract and checks the container's pinned-revision
receipt against the WAV bytes. Private-reference mode requires the storage
receipt to identify the authorized write, owner, key and WAV checksum before
settlement. The offline crash test after a closed write recovers by returning
the hold and cleaning up the orphan. Resuming a successful delivery from
persistent broker evidence remains a future integration.

### Local launcher and private audio broker

The local Windows launcher uses an unnamed Job Object with kill-on-close and
breakaway disabled. It assigns the worker at process creation and explicitly
lists inherited I/O handles. A separate helper observes the original process
handle and the Job Object's active member count. It kills remaining descendants
after a parent exit or on cancellation or timeout. Real tests exercise a
detached Node child inside this boundary. See the [Windows Job Object contract](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
and [creation-time assignment](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute).

Exclusive intent creation prevents two starts and lets a fence win before a
delayed start. The signed exit record binds job, execution, worker, epoch,
launcher and attempt IDs, process PID and creation time, outcome, receipt ID,
and the output hash. The controller persists the independently verified receipt
ID. A replacement can request cancellation through the durable stop marker.
Without a signed exit or a prelaunch tombstone, capacity remains occupied and
recovery never kills a process identified only by PID. This holds even if the
original launcher died after the helper observed an empty job and before the
launcher could sign it.

The Windows adapter runs controlled synthetic binaries using existing Python.
It assumes an integrity-protected registry, a stable launcher identity and
signing key, and a trusted OS account. The fixture shares a Windows account
with the child. It establishes kernel job membership for directly created
children, with no adversarial same-account isolation proof. A process brokered
by an external system service is outside this boundary. Power-loss persistence
and rollback of the registry have not been tested. Treat missing or corrupt
records on an untrusted or restored host as uncertain. The fixture does not
exercise Qwen, GPU-context recovery, or RunPod termination.

The private broker uses transactional local SQLite storage, AES-256-GCM
bound to object identity, and an injected authorization policy. It stores one
immutable payload per write and retains a permanent tombstone after erasure.
The write and fence transactions serialize late writes across connections.
Use a protected local directory and stable secret provisioning. The broker
rejects wrong or missing keys and validates stored ciphertext before replaying
a write receipt. SQLite
payload removal cannot attest physical erasure from disks or backups. Remote
integration needs authenticated TLS, an independent storage authorization
broker, authoritative object-version and multipart deletion evidence, and a
retention policy for backups and tombstones.

The disposable PostgreSQL customer fixture connects the existing controller,
supervisor, append-only credit ledger and private reference flow to the
launcher and broker. It runs a real synthetic Node child, discards the committed
finish acknowledgement and recovers via status. It verifies retrieval is blocked
before settlement, checks one capture, reopens the broker for authorized
retrieval, then revokes consent and checks cleanup. The lost-start test holds
capacity until the launcher fences the unstarted assignment, then rejects
delayed launches. A separate fixture exercises abrupt exit after broker
commit. Settlement recovery returns the hold, erases unsettled output, and
keeps it unavailable for delivery.

### Next provider integration test

#### Linux host boundary and transport

The existing launcher uses the same signed, exclusive assignment journal on
Linux. Its trusted Python helper creates an execution-specific cgroup v2
subtree, moves its bootstrap into it before running user code, drops to a
separate UID/GID, clears supplementary groups and the environment, and sets
`no_new_privs`. It observes the direct child and `cgroup.events`, kills
remaining descendants through `cgroup.kill`, and removes only its own empty
group. Process groups alone cannot contain a descendant that calls `setsid`.
Use root-owned protected paths on a disposable host and hide writable cgroups
and privileged control sockets from inference. This helper does not create
container, mount, or network isolation. [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)

If the helper is killed, the cgroup can remain populated and the verifier
rejects the unacknowledged execution. The signed journal identifies the
launcher, host generation, assignment and attempt, and records the boot ID
and cgroup inode alongside the child PID. For any launched Linux process the
controller's verifier also requires the configured accelerator-release
callback. There is currently no real implementation of that callback.

The dedicated worker listener uses TLS 1.3 with client certificates, explicit
trust roots and server hostname validation. It resolves the peer certificate
hash against a trusted inventory on every request. Expiry and revocation
deny subsequent requests, including on existing connections. Rotate by
enrolling the replacement certificate and retiring the old pin. Requests
still use the existing authenticated frames and controller replay and epoch
checks. This listener is unwired. The test uses real TLS with synthetic
certificates, an in-memory inventory and repository, and a stubbed termination
verifier. Production enrollment, secure key distribution, durable revocation,
and host-generation association are pending. Assign each new host generation
a unique worker UUID and durably bind it to the Pod ID and boot identity before
admission. Never remap an existing worker ID to a replacement host. Store
certificate pins and epochs outside inference, use a separate credential for
object access, and keep terminated generations permanently ineligible to start.

#### Provider selection and v2 observations

| Option | Lifecycle, privacy, and operating cost |
| --- | --- |
| Dedicated Secure Cloud Pod | Direct control of the custom image and supervisor. Can keep a model warm, with idle GPU cost. The provider must first demonstrate the host privileges and CUDA-compatible network isolation required by the launcher. |
| Managed Serverless | Flex workers can scale to zero with cold starts. Active workers cost money while idle. Managed retries, worker eviction, cancellation, and job status do not establish termination of the assigned process tree or prevent late work under our execution ID. Keep reference audio out of the job payload. |
| Secure Cloud Pod plus separately authenticated supervisor | Preferred for the first synthetic customer transaction. Keep the existing controller, storage authorization, and settlement outside the inference container. This adds a control channel and host inventory while letting us test the trust boundary directly. Revisit Serverless after its retry and fencing semantics can be demonstrated. |

Sources for provider behavior and pricing are [Pod lifecycle](https://docs.runpod.io/pods/manage-pods),
[Serverless request operations](https://docs.runpod.io/serverless/endpoints/send-requests),
and [Serverless billing](https://docs.runpod.io/serverless/pricing). No quote or
live account status was checked during this milestone.

The smoke runner already uses HTTPS with Bearer authentication on REST v2
for Pod creation, inventory, lookup, catalog and deletion. Its optional
balance query still uses GraphQL because v2 has no equivalent. Use an
operator-confirmed balance as the fallback and remove the legacy query
before GraphQL retirement. No existing REST v1 call was found. See
[RunPod API migration guidance](https://docs.runpod.io/api-reference-v2/migrate-from-v1).

The new read-only v2 observer distinguishes the documented states and checks
the exact Pod ID, name and Secure Cloud tier. It refuses redirects and keeps
timeouts, permission errors, malformed replies and rate limits unknown.
`EXITED` is resumable. `DELETE` returning 204, an exact lookup reporting
`TERMINATED`, or a 404 are control-plane observations. None alone is an
execution receipt. Reconcile deletion with authenticated inventory, the
durable association and credential revocation, and independently validate
what RunPod guarantees about processes and pending actions. Detect image or
container restart before re-admitting the worker. [Get Pod](https://docs.runpod.io/api-reference-v2/pods/get-a-pod) · [Terminate Pod](https://docs.runpod.io/api-reference-v2/pods/terminate-a-pod)

#### Operator recovery and private storage

Keep a durable incident record for unknown host, unverified termination,
storage cleanup pending and settlement outcome unknown. Record the job,
execution, epoch, host generation, reason and verifier receipt identities.
Disable new claims for the suspect generation. Retry observations with
backoff and escalate missing receipts or provider outages to an authorized
operator. Release occupancy only after the execution fence is verified or
the exact generation is independently proven dead and permanently denied
new starts. Consult the existing settlement record before any financial
transition. Ambiguous evidence must neither capture nor refund credits.
Retry reference and output cleanup independently.

The SQLite broker contract is the integration boundary. A production adapter
needs a private bucket, broker-only scoped credentials, authenticated
encryption and SHA-256 verification, immutable conditional writes, and a
durable mapping from the write ID to the committed object version. Keep
multipart disabled for the first pilot. If enabled later, persist every
upload ID, fence new and queued writes, abort outstanding parts, and verify
all versions and delete markers through complete listings before acknowledging
cleanup. A key's absence from a current-object lookup alone is insufficient.
Define retention for replicas, backups and tombstones with the provider.
The real object-store adapter and erasure verification are still pending.

#### First controlled synthetic transaction

Use synthetic input with the pinned image and an isolated backend. Verify
CUDA with restricted worker egress, including child processes. Kill the
supervisor after a durable start and interrupt the finish acknowledgement.
Require a trusted GPU-host generation identifier, enforced per-execution
process-tree containment, and proof from outside the inference workload that
the entire tree and CUDA context are gone. If the host stops responding,
retain occupancy until the provider proves deletion of that exact host
generation and the dispatcher has durably blocked further starts. Exercise
those conditions through mutually authenticated TLS. Validate private-store
version deletion and multipart aborts independently of application receipts.
Check that execution is never duplicated, occupancy survives uncertainty,
stale epochs cannot publish output, verified termination can release
occupancy, and the stored WAV hash gates exactly one settlement. Verify
temporary object erasure after queued cancellation, timeout and a delayed
write. Record cold pull, startup, warm inference, idle, teardown and total
billed time per valid output before drawing pricing conclusions.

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
