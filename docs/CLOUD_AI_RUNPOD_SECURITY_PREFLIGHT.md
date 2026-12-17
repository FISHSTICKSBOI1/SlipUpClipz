# RunPod synthetic security preflight

## Decision

Prepare a single Secure Cloud Pod with a separately authenticated supervisor.
Customer deployment remains gated. RunPod documents custom images, Pod
restart and deletion, SSH, and Secure Cloud placement. Its public Pod
contract does not establish writable delegated cgroup v2, non-root placement
authority, a provider-enforced egress policy, or process/CUDA cessation
evidence independent of the Pod. Disabling Global Networking and closing
published ports do not establish outbound denial. Earlier synthetic work on
this project observed denied namespace creation and a CUDA incompatibility
with the custom seccomp policy. Use the proposed Pod to measure the actual
capabilities without enabling privileged mode or reusing the synthetic
no-isolation inference path.
[Pod creation](https://docs.runpod.io/api-reference-v2/pods/create-a-pod) ·
[Pod lifecycle](https://docs.runpod.io/pods/manage-pods) ·
[Global Networking](https://docs.runpod.io/pods/networking)

## Draft image replacement and SSH bootstrap

Prefer RunPod's public `runpod/base:2.1.0-cuda1281-ubuntu2404`,
pinned as
`runpod/base@sha256:0fd697164728f7a772f191d1185bc0bc425bdad2f1598b37d37a5ce3c132ef3b`.
This is a draft replacement. The current simulator allowlist remains on
the original image and rejects the replacement. Review and issue a fresh
manifest before changing the allowlist. No live manifest was issued.

The public OCI manifests and configuration establish Linux amd64,
compressed layer sizes, and package installation history. The last
column uses a 3× planning scenario in decimal GB. Extraction was not
measured and host pull/unpack space is distinct from Pod writable disk.

| Option | Publisher, tag and Linux amd64 digest | Build evidence | Compressed / 3× |
| --- | --- | --- | --- |
| PyTorch | RunPod, `runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404`, `sha256:4d1721e62b56d345c83b4fd6090664be6daf9312caab5b2e76f23d8231941851` | CUDA 12.8.1, Python 3.12, OpenSSH. RunPod reports Python 3.12.3 and working CUDA with this tag on a 4090. | 10.56 / 31.69 GB |
| RunPod base | RunPod, `runpod/base:2.1.0-cuda1281-ubuntu2404`, preferred digest above | CUDA 12.8.1, Python 3.12 and OpenSSH. Build history removes host keys. | 6.63 / 19.89 GB |
| Custom derivative | Proposed SlipUpClipz image derived from NVIDIA `12.6.3-runtime-ubuntu24.04`, base digest `sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1`. No derived tag or digest exists. | CUDA 12.6.3 base. A derivative would pin Python, OpenSSH and account-management packages at build time. | Base 1.53 / 4.59 GB, derivative unmeasured |

Both RunPod images default to NVIDIA's entrypoint and `/start.sh`, with
root startup. RunPod's startup reads `PUBLIC_KEY`, creates missing host
keys and can launch Nginx. Current startup gates Jupyter on explicit
settings, but the older PyTorch image's embedded script was not executed.
Neither stock startup is approved for the security pilot. CUDA 12.8.1
needs an updated placement filter of at least 12.8 and a host driver that
initializes the image successfully. NVIDIA's runtime mounts CUDA driver
libraries with the compute capability and NVML/`nvidia-smi` with utility.
Neither driver access nor the exact diagnostic binary path is proven on the
candidate Pod. 30 GB is plausible for the base, with actual headroom still
unverified. PyTorch adds 3.93 GB of compressed layers that the probe does not
use. Pull time and cache state remain unknown.
[RunPod base source](https://github.com/runpod/containers/blob/base-v2.1.0/official-templates/base/Dockerfile) ·
[RunPod PyTorch image notes](https://github.com/runpod/runpod-plugins-official/blob/main/plugins/runpod/skills/runpod-templates/reference/pytorch.md) ·
[RunPod startup](https://github.com/runpod/containers/blob/main/container-template/start.sh) ·
[NVIDIA driver capabilities](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)

Keep NVIDIA's entrypoint and propose `/bin/sleep infinity` as the CMD.
Expose only `22/tcp`. Keep provider SSH and Jupyter startup disabled.
Verify that an independently authenticated root management channel still
works with this override. From that exact Pod's authenticated management
channel, run the reviewed `security_ssh_bootstrap.py` with one dedicated
operator Ed25519 public key on stdin. No keys go in provider environment
metadata. The bootstrap generates a fresh ephemeral host key, validates
its config with `sshd -t`, prints only the host public key, and starts
foreground sshd for the unprivileged `slipup-pilot` account. It disallows
root login, password auth, TTY and forwarding. It refuses to reuse its
state directory. It does not install packages or start HTTP services.

Bind the returned public key to the exact authenticated Pod ID, direct
endpoint and generation before SSH. Use a dedicated local client key and
strict known-hosts checking. Reject a new key, endpoint or generation and
terminate that run. Never accept a scanned key as independent evidence.
Keep the operator SSH UID separate from the inference UID. Trusted
management verifies and promotes staged files into the root-owned probe
directory. The inference UID must have no access to management sockets
and must be unable to change cgroup membership or network policy.
[Direct SSH requirements](https://docs.runpod.io/pods/configuration/use-ssh)

The current manifest requires the fingerprint before create, while
the draft bootstrap reveals it after create. A reviewed one-time
authenticated post-create binding to the manifest and Pod generation is
required before use. Verify that a management channel can provide that
key with the stock startup bypassed. If either fails, abort. Runtime
`sshd` validation, locked-account PAM login, absence of other listeners,
non-root Python imports and the actual NVIDIA device mounts still need
checking. The installed WSL distro lacks sshd, so the draft daemon
execution was mocked. Its real cgroup fixture verified dropped capabilities,
cleared groups, `no_new_privs`, and denied write access to its own and its
parent's cgroup controls. Egress policy ownership remains a provider gate.

## Existing simulator configuration and approval gate

- One on-demand Secure Cloud RTX 4090 with 24 GB VRAM, at least 35 GB listed
  RAM, 32 GiB usable memory, and 4 vCPU. Prefer the previously used EU-RO-1
  if the current quote and inventory qualify. Fix one region in the approval.
- Use the existing pinned NVIDIA CUDA image
  `nvidia/cuda@sha256:2c8193530ecc423e0f123d0c85b68a15d1395adcddabfc943e2523dbfde172e1`.
  Use a 30 GB temporary container disk, zero persistent or network mounts,
  no queued deployment, no Jupyter or global networking, and verified SSH
  only. Verify the base has Python, the NVIDIA driver library and
  `nvidia-smi` before proceeding. Do not do package installs during the pilot.
- Transfer only `host_security_preflight.py`, `linux-cgroup-fixture.py` and
  `linux-cgroup-launch.py`, preserving their repository-relative paths.
  Generate and approve their SHA-256 manifest locally. No Qwen, audio, model
  archives or production secrets.
- Target 15 minutes total, stop probes and invoke deletion by minute 20,
  verify deletion by minute 30. The approval maximum is one Pod at
  **$1.00/hour all-in, no top-up and a $0.50 planning target**. At the public
  $0.89/hour compute rate and the previous $0.004/hour 30 GB disk quote, 15
  minutes is about $0.224 and 30 minutes is about $0.447 before applicable
  fees. RunPod documents per-second Pod billing and no data ingress or
  egress charge. Verify the regional quote, minimum balance, taxes and
  auto-pay before asking for a run digest. No live quote was obtained.
  Refuse launch if the estimate exceeds the target. The hourly rate is
  a rate limit, with no $1 total cap. A watchdog and
  time limit do not guarantee a provider-side financial cap during an
  outage. If a provider-enforced $0.50 ceiling is mandatory and unavailable,
  this is NO-GO. [RunPod public rates](https://www.runpod.io/pricing) ·
  [Pod billing](https://docs.runpod.io/pods/pricing)
- Before any spending, separately approve the exact fresh one-run digest,
  regional quote, image, artifact hashes, nominated dual-stack canary,
  automation deadlines and deletion procedure. The mock-only runner now
  implements the 20/30-minute schedule, bounded loopback REST v2 transport
  and an independent watchdog entry point. The live transport and
  supervised launch path still require review before minting a real
  approval digest. Older smoke modes have different deadlines.

| Elapsed | Estimate at $0.894/hour |
| --- | ---: |
| 10 minutes | $0.149 |
| 15 minutes | $0.224 |
| 20 minutes | $0.298 |
| 25 minutes | $0.373 |
| 30 minutes | $0.447 |
| 40 minutes | $0.596 |

The example includes $0.890/hour compute and $0.004/hour temporary disk,
plus zero configured persistent storage. The estimate excludes unconfirmed
taxes or fees. Confirm transfer and storage charges in the actual checkout.
The provider requires available credits for at least one hour of the chosen
configuration, so the example minimum balance is $0.894 before extra
charges even though the expected usage is lower. Confirm the console
balance, auto-pay off, final quote and ability to delete through the console
with the account owner. [Pod pricing](https://docs.runpod.io/pods/pricing)

The old `--terminate-after` and `--stop-after` flags are unsuitable.
RunPod's tooling repository states the backend never enforced them, and
the CLI release log records their removal. No provider-side deletion
timer is established for this REST v2 path.
[RunPod tooling guidance](https://github.com/runpod/runpod-plugins-official/blob/main/plugins/runpod/skills/runpodctl/SKILL.md) ·
[CLI releases](https://github.com/runpod/runpodctl/releases)

## Offline watchdog and approval contract

`security_experiment.py` stores a single reviewed canonical manifest and
digest per protected SQLite journal. The explicit approval expires and is
consumed before the only create call. Artifact bytes and watchdog source
are checked before create. The generated name includes the run ID and the
returned Pod ID becomes immutable. The journal must remain outside the Pod
under an OS account trusted to authorize the experiment. It contains
references and a public SSH fingerprint, with no secrets. Protect the
journal against replacement, offline edits and restore from backups.

The separate watchdog process opens the same journal and records sanitized
observations independently of the probe. It can recover a possibly
successful create from a unique inventory entry with the exact name,
request ID and manifest digest in the returned environment, matching
creation window and expected allocated configuration. It then verifies
the exact Pod lookup before deletion. It never
retries creation or restarts the probe. It begins cleanup on failure,
unexpected disappearance, or at minute 20. It reconciles an exact Pod
lookup, complete inventory and residual checks in two spaced observations.
At minute 30 it records unresolved cleanup as requiring a console operator.
Provider resource deletion remains distinct from authoritative GPU execution
fencing. The loopback HTTP fixture kills the watchdog after the server
receives deletion, then restarts it to reconcile the same journal. It
cannot prove survival if the local computer loses power or network access.

The adapter has a separate production configuration with a fixed HTTPS
origin, OS certificate trust, hostname verification, and separate connect and
read timers. Activation is disabled in source with no CLI or environment
override. The watchdog CLI accepts only loopback and synthetic tokens. The
HTTPS fixture exercises the same request path and validates certificate
trust, expiry, and hostnames. It implements bounded REST v2 create, lookup, inventory
pagination, delete, and queued and volume checks. It refuses redirects
and has no legacy API fallback. It records a retry window after HTTP 429
and escalates if the window extends beyond the deadline. A DELETE reply
does not become a confirmation. The run report separately reports
control-plane disappearance, credential revocation, execution authorization
invalidation, and host fencing. Only the first can be established in the
synthetic procedure, and it is simulated by this fixture. The fixture also
verifies an HMAC over the final report and rejects a tampered report. Keep
the audit key separate from provider credentials. This protects report
integrity for parties sharing that key and does not attest provider behavior.

Bind the live watchdog to a separate credential reference after review,
validate the pinned SSH key and actual boot identity, and capture independent proof of
canary reachability and denial. The probe's local boot and namespace hashes
are correlation hints. They do not attest host ownership. Verify fresh
allocated quote and verify the exact file bytes again at transfer.
The approval records a fresh regional quote, sufficient balance, both
automatic payment and top-up disabled, acceptance of the uncapped $0.50
target, console access, and a named supervisor. Before an approved live
test, have that operator stay online with console access from a separate
device or connection. A dedicated Windows process can be restarted using
the protected journal after a crash. There is no installed Windows service,
scheduled task, or external supervisor, so PC shutdown or disconnection
requires the operator to take over. Automatic recovery does not issue
another create command.

Before requesting approval for a real experiment, review the one-run live
entry point and rehearse its operator takeover. Bind the nominated operator,
the region and actual GPU/disk quote, exact image and artifact hashes,
the approved SSH host fingerprint and dual-stack canary, the run ID and
expiring digest, $1/hour maximum, no automatic funding, 20-minute cleanup
trigger and 30-minute submission deadline. Require explicit acknowledgement
that $0.50 is a target and that an outage may extend charges. The present
HTTPS exercise uses a local simulator and does not establish these checkout
facts or activate a live entry point.

Before creation, have the watchdog open the protected journal and verify
its heartbeat. Export the controller's non-secret `operator_handoff()`
record to a second device. It identifies the run, digest, exact name,
configuration, plan and expiry times, and relative deadlines. An operator
without the Pod ID can use this window to locate the candidate. Update
the second copy with the observed start time and exact ID when available.
The HTTPS simulator rehearsed takeover after losing the create response
and both journal connections, using only the pre-create handoff. Real
RunPod console access and metadata visibility require account-owner review.
Use the exact same journal after a watchdog crash. Keep the operator on
the separate connection until reconciliation finishes. End the rehearsal
if the operator or emergency connection is unavailable.

### Manual reconciliation after a lost create or delete response

1. On the second device, open the pre-create handoff. Use the actual UTC
   launch time if available, otherwise the plan-to-expiry window. Use the
   bound Pod ID if present. Preserve the original journal when accessible.
   Do not issue another create request.
2. In the same RunPod account or team, check **Pods** and queued work
   across regions. Inspect candidates using the exact generated name,
   provider ID if known, run and digest environment markers, creation time,
   Secure Cloud region, image and allocated configuration. A name alone
   is insufficient. If these fields are absent or conflicting, use the
   account owner or RunPod support to confirm identity.
3. Terminate only the verified Pod from **Pods** using **Terminate**.
   Confirm removal through an exact lookup and refreshed inventory.
   Inspect queued deployments and network/global volumes for residuals.
   Do not delete unrelated storage. Record the Pod ID, observed status,
   UTC time and any outstanding billing or support follow-up.
4. Remain on duty until cleanup is corroborated. An outage or ambiguous
   result at minute 30 requires escalation and continued manual follow-up.

## Final offline readiness review

### Launch composition and pinned image

The simulator uses `security_launch.rehearse` to validate the stored
manifest and exact artifact bytes, arm the independent watchdog, obtain
acknowledgement of the pre-create handoff, create once, and bind the exact
allocation. It checks the trusted SSH fingerprint before transfer and
feeds the two probe phases into the existing lifecycle and signed report.
The HTTPS path is real loopback TLS. The SSH connection, transfer, and
probe results in this composition are fixtures. Lost acknowledgements,
watchdog restart and operator takeover are exercised by the companion
loopback tests. The live gate stays disabled.

The approved files preserve all three paths below under
`/opt/slipup-security`. Verify hashes on the exact source bytes and again
at destination before execution. The probe uses only Python's standard
library, and the launcher requires Python 3.9 or newer for
`Path.is_relative_to`. The host fixture needs the trusted management
principal; the worker must run under the separate unprivileged UID in
the reviewed isolation boundary. Do not run the worker as management.

| Path relative to the staging root |
| --- |
| `tools/gpu-smoke/host_security_preflight.py` |
| `tests/cloud-ai/linux-cgroup-fixture.py` |
| `netlify/lib/cloud-ai/provider/linux-cgroup-launch.py` |

Exact host command from that root:

```sh
/usr/bin/python3 -I -B /opt/slipup-security/tools/gpu-smoke/host_security_preflight.py host --cgroup-fixture /opt/slipup-security/tests/cloud-ai/linux-cgroup-fixture.py
```

The fixture resolves the helper relative to its own file, independent of
the caller's directory. The worker uses the same absolute probe path with
`worker --ipv4 <approved-v4> --ipv6 <approved-v6> --port <approved-port>`.
Its only external executable is `/usr/bin/nvidia-smi`. Verify that exact
path, `libcuda.so.1` access, necessary GPU device permissions and
cgroup/procfs availability at the allocation. NVIDIA records
`compute,utility` in the pinned image; driver components come from the
runtime. [NVIDIA driver capabilities](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)

For the exact digest above, the public registry's Linux amd64 image
configuration records CUDA 12.6.3 runtime packages. Its install history
does not establish Python or OpenSSH server availability. The prior
successful smoke path installed `openssh-server python3 util-linux`
and configured SSH explicitly. This manifest disables provider SSH setup
and supplies no replacement bootstrap. Do not approve the proposed
no-install launch on this evidence. The smallest correction is a reviewed
prebuilt CUDA derivative or verified provider image with Python, restricted
SSH and required utilities already present. Prove the toolchain and
non-root imports without GPU first. A new image needs a new digest and
manifest. Only manifest and config metadata were retrieved for this
review, with no image layers.

### SSH trust procedure

1. From authenticated management, record the exact Pod ID, run/digest
   markers, region, image and current generation. Obtain the numeric
   direct SSH endpoint from that Pod's exact REST v2 lookup.
2. Obtain the per-run SSH Ed25519 public key independently. Either use a
   reviewed bootstrap that provisions a pre-generated per-run host key
   through a protected channel, or have the authorized operator inspect
   the host key from the authenticated terminal for that exact Pod.
   The current manifest requires a pre-bound fingerprint. If using
   post-create inspection, review a separate authenticated binding before
   automating it. Do not substitute a scanned key for that evidence.
   Never place the host private key in the manifest or provider-readable
   environment metadata.
3. Compare the independent public key's SHA-256 fingerprint with the
   approved pin. Write an exact endpoint/key `known_hosts` entry and use
   strict checking, an explicit identity, batch mode and disabled
   forwarding. Reject changes, including a replaced or restarted Pod.
   Recheck Pod identity and generation before transfers and phases.
   If no trusted bootstrap or independently authenticated terminal is
   available, stop and terminate the exact Pod.

**NOT READY — SPECIFIC BLOCKERS.** The loopback HTTPS adapter, watchdog
restart, and independent operator takeover passed in simulation. The real
transport remains source-disabled and the paid one-run launch path has no
reviewed composition that arms the live watchdog and runs the probe over
pinned SSH. The account owner still needs to verify console visibility of
the exact identity markers and emergency termination from the backup
connection, and confirm a current eligible regional quote, balance, disk
charges, one GPU, zero persistent volumes, automatic payments and top-up
off, and an operator present through cleanup.

### Proposed manifest for owner review

No real run ID, expiring approval, or canonical manifest digest has been
issued. Region is provisionally EU-RO-1. Its availability, checkout quote,
dual-stack canary and SSH host fingerprint remain unresolved.

- One Secure Cloud RTX 4090, 24 GB VRAM, at least 35 GB listed RAM and
  4 vCPU. Require 32 GiB usable on the allocated host. Review the RunPod
  base replacement digest above. Use 30 GB temporary disk and no persistent volumes. Only
  pinned SSH and the approved synthetic canary are in scope.
- Target 15 minutes. Begin cleanup by minute 20 or earlier on identity,
  capability, probe, rate, connectivity, or supervision failure.
  Escalate any unconfirmed deletion at minute 30. Rate at most $1/hr
  all-in, no top-up, with the $0.50 planning target acknowledged as
  unenforceable. Example prepaid minimum $0.894.
- Credentials by reference only: `runpod-create`, `runpod-watchdog`,
  `pilot-ssh-client`, `pinned-pod-host-key`. No Qwen and no recordings.
  Probe code is unchanged from `ac97331b`. Bind the final controller
  and transport bytes from the reviewed checkpoint when issuing the digest.

| Probe artifact | SHA-256 |
| --- | --- |
| `host_security_preflight.py` | `de72a30f7396cd029828563d760c6098790ccd13aba09dd3ef67780eedf3b546` |
| `linux-cgroup-fixture.py` | `d7ea70106e1d6e4f8827410212a820dc862b5cc9a601df0b583a40471540ce92` |
| `linux-cgroup-launch.py` | `deae07d4fff97d9c29e14883734e9e1643a433c93b50737ce78abe7576e5400e` |

Draft bootstrap SHA-256
`b9f9302050255ca1dab626bf1843ef81b793763d26a05c92295e390c512a5f4b`.
Bind the file and exact startup command into the reviewed replacement
manifest. The existing probe invocation and staging paths apply.

| Provider capability | Required observation |
| --- | --- |
| Cgroup delegation | Trusted supervisor creates and controls a writable v2 subtree. Inference UID cannot mutate it. |
| Worker and detached descendant containment | Inspect exact group membership and verify detached child remains contained. Cancel the group and observe it empty from outside inference. |
| CUDA initialization and release | Exactly one visible GPU and successful allocation. Independent observer associates the CUDA workload to the exact execution and confirms its context is gone after exit or cancellation. |
| IPv4 and IPv6 outbound isolation | Both canaries first reachable through management. Inference and its child fail TCP and UDP, with no received payload and independent verification of the isolation policy. |
| Worker identity and host generation | Authenticated worker and exact generation match the trusted enrollment. Stale certificate or generation loses authority. |
| Independent termination evidence | Proof from outside inference covers the exact process tree and GPU context, or a separately established permanent host-generation fence. Missing evidence means occupied. |
| Provider deletion | Exact lookup plus complete Pod, queue, and volume reconciliation corroborates removal. This does not release GPU execution occupancy. |

Inconclusive observations stay inconclusive. The isolated dry run does
not enroll or revoke production workers, touch credits, or authorize the
customer workflow. The next action is to review and rehearse the live
launch composition with an authorized operator, then freeze the verified
configuration into a fresh digest for separate approval.

## Run order and stop conditions

1. Record exact Pod ID, region, image, start marker and boot/generation
   identity through trusted management. Arm an independent REST v2
   watchdog before create and retain the authenticated console as a second
   cleanup route. Verify pinned SSH and the isolated inventory.
2. Run the host phase with the sibling cgroup fixture path.
   `python3 -I -B tools/gpu-smoke/host_security_preflight.py host --cgroup-fixture tests/cloud-ai/linux-cgroup-fixture.py`
   The helper needs a protected cgroup v2 subtree and a management
   principal distinct from the inference UID. The fixture checks natural
   exit, a detached child, cancellation, timeout, and helper death while an
   independent observer sees the group populated. Missing delegation,
   unstable membership or unreadable independent evidence stops the run.
   Do not enable privileged mode or grant cgroup write access to inference.
3. Establish a reachable operator-owned TCP/UDP canary on both IP families
   from the management plane. Run the worker phase as the inference UID
   inside the proposed network boundary with the nominated canary addresses
   and port. Require egress failure in both the worker and child, no canary
   receipt, and a trusted configuration inspection showing no routes or
   external relay, mounted control socket, or writable cgroup interface.
   The probe conservatively rejects ambiguous timeouts and unreachable
   routes. A network-none namespace may return ENETUNREACH, in which case
   independently inspect that namespace before designing an accepted test.
4. The worker phase checks one visible device, driver CUDA context creation,
   one MiB allocation, context destruction, and NVML process counts around a
   killed CUDA child. GPU hardware is needed only for these checks. CPU can
   establish process containment and exercise the network policy. Counts
   measured inside the same container are diagnostic. Require a separate
   observer on the exact GPU and generation to identify the CUDA process
   and confirm resource release, including after cancellation. Repeat with
   a controlled container restart and verify durable state and stale pin
   rejection before admission. This restart sequence is manual in the
   source-level plan.
5. Terminate the exact Pod and confirm terminal status or lookup absence
   plus empty paginated Pod and queued inventory for the run. Verify no
   billable volumes, check the billing record, and use the independent
   console if the watchdog cannot confirm cleanup. Successful API deletion
   is evidence for resource cleanup, distinct from the independent proof
   required to release customer execution occupancy.

Fallback if capabilities fail: use a GPU VM with administrative control and
an independently observable NVIDIA runtime, per-execution cgroups and
provider or host-enforced egress policy. For an inference container with
network disabled, keep the authenticated supervisor and private storage
broker on the management side. Establish CUDA and isolation before shipping
Qwen. Preserve the observations from the failed Pod and end the pilot.

## Offline production integration

Migration 004 is opt-in and additive. It records a unique worker per
generation, the Pod and boot identities, enrollment and revocation
timestamps, certificate pins and secret-manager references. Claim persists
the generation with the existing job, execution, fingerprint and epoch.
The controller rechecks certificate and generation under its existing
serialization lock. Rotation retires the preceding pin in the same
transaction. Invalidation does not release a running or unacknowledged slot.
The read-only launch authorization check must be paired with the protected
exclusive launcher intent and a durable revocation/stop barrier at the
host to cover the check-to-exec race. Until absent or stopped evidence
arrives, protect capacity and reject suspect results.

The trusted enrollment service remains an integration gate. Have the
supervisor generate its private key locally and submit a CSR only after
attesting the exact Pod and launcher generation through a separate trusted
management channel. Issue a short-lived client certificate from an isolated
CA. Provision the frame secret independently through a scoped secret store,
never through the worker image. Keep certificate and generation records for
audit. An operator must corroborate host loss and revoke the generation.
The trusted independent CUDA-release and permanent host-fence verifier,
CA issuance, credential delivery, and least-privilege controller DB role
are pending. Do not apply 004 to the existing database as part of this pilot.

Keep private audio behind the broker. Use canonical job/reference names,
single-part conditional writes with immutable version IDs, ownership-bound
integrity receipts, and reauthorize reads after settlement. Before retry,
query the exact version/write after an ambiguous PUT. Fence delayed writes
before deleting every version and delete marker. If multipart is later
enabled, track and abort every upload ID and verify complete version and
upload inventories across pagination and eventual visibility. Test with
private storage outages, expiry and restarts, including a write that lands
after cancellation. Verify encryption and retention for replicas and backups
separately. Local tombstones establish logical denial, not physical erasure.

For Docker recovery, use the existing
[recovery sequence](CLOUD_AI_CUSTOMER_READINESS.md#docker-recovery-handoff)
after reaching the preferred 20 GiB free on D:. Confirm all existing image
layers via a real no-pull start, then validate restricted networking and
CUDA, run one synthetic Qwen WAV, verify its hash and inspect worker and
temporary data cleanup. The manifest alone cannot establish readable layers.
The security preflight has no dependency on that image.

For later pricing, measure billed image pulls, cold starts and warm
generation, idle residency, failures and retries, transfer and storage,
and effective throughput at concurrency with cancellation and recovery.
Use those results to model prepaid nonexpiring credit margins. This pilot
does not establish customer prices or capacity.
