# Worker enrollment fallback while Salad IMDS tokens fail (design, 2026-11-26)

**Status:** proposed and not implemented. Synthetic pilot only. It doesn't replace the requirement for provider-attested identity before customer audio.

## Why
Step 3 runs 1 and 3 showed `GET http://169.254.169.254/v1/token` (`Metadata: true`) returning **HTTP 500** inside our Salad containers, so `pilot-enrollment.cjs` has no `verifyIdentity` evidence. The rest of enrollment is already built and tested offline:
- `pilot-enrollment.cjs`: worker-held P-256 key, signed challenge, `verifyIdentity`, `verifyInventory`, atomic `consume`, short-lived `issue`.
- `pg/pilot-enrollment-permits.cjs` and migration 008: one-use permits bound to lease, group, instance, generation and key hash, with a server nonce.

## Options considered
| Option | Secret visible to the provider or project users? | Binds the worker key to the exact instance? | Verdict |
|---|---|---|---|
| A. IMDS JWT (original) | No | Yes, if the claims are as assumed | **Blocked**: HTTP 500 |
| B. **Log-attested key binding** | **No enrollment secret at all** | Yes: by Salad's log labels (`container_group_name`, `instance_id`, `machine_id`) for that instance's stdout | **Recommended** |
| C. Per-run one-time ticket in a Salad environment variable | Yes: readable by anyone with project read access or the API keys, and by Salad | Only indirectly (inventory check) | Weaker fallback, only if B fails |
| D. Operator copies a key fingerprint by hand | No | Yes, by a human reading the portal logs | Good for one rehearsal, not repeatable |

## Recommended design: B. Log-attested key binding
1. **Start** the exact pinned group as in step 3. Nothing enrollment-related goes into the image or the environment.
2. **Worker** generates a P-256 key in memory (non-exportable in practice; never written to disk) and prints **one** JSON line to stdout:
   `{"slipup_enrollment_key":"<sha256 of SPKI DER, hex>","v":1}`
3. **Supervisor** (controller side, watchdog/management key, already polling) queries `log-entries` for `resource.type = "container"` and the exact group. It accepts the line only if **all** of these hold:
   - `labels.instance_id` and `labels.machine_id` equal the single running instance it already recorded through the management API;
   - the log `time` is after Start and before the startup deadline;
   - it's the **only** `slipup_enrollment_key` line for that group since Start. **Two different values abort the run**: emergency-stop, revoke the generation, mark the attestation compromised.
4. The supervisor writes an **attestation row** through the existing permit authorizer: `authorize_pilot_enrollment(lease, groupId, instanceId, generation, deadline, keySha256, nonceSha256)`. This is the only place a key becomes eligible.
5. **Worker enrolls** through the existing protocol, reaching the enrollment endpoint through the Cloudflare Access app:
   - The server returns a nonce only if a permit exists for exactly this key hash.
   - The worker signs `enrollmentProof` (binding, nonce, evidence digest, public key).
   - `verifyIdentity` (new adapter `log-attested`) returns `{audience, keySha256, organization:'<PILOT_SALAD_ORGANIZATION>', project:'<PILOT_SALAD_PROJECT>', groupId, instanceId, issuedAt: attestation time, expiresAt: startup deadline}`, read from the attestation row, **not** from anything the worker sends.
   - `verifyInventory` re-reads the management API: exactly one instance, the same `instance_id` and `machine_id`, state running, matching profile.
   - `consume` burns the permit atomically. `issue` returns an mTLS certificate for the enrolled key and generation, valid no later than the run deadline.
6. **Retirement is unchanged.** The generation is revoked at Stop; the receipt and absence proofs are the same as step 3.

### What B guarantees, and what it doesn't
- **Guarantees:** only a key whose fingerprint appeared on the **stdout of the exact instance** Salad reports for our group, after our Start, can enroll, and only once, before the deadline. Someone who can read logs or the API can't enroll, because they don't hold the private key. A replayed fingerprint from an earlier run fails, because the instance, lease and generation differ.
- **Trusts:** Salad's log pipeline to label stdout correctly (similar trust to IMDS, but weaker, since it isn't a signed token), and **every process inside the container**: anything that can write to stdout could print its own key first. With no customer audio and only our pinned code, that's acceptable; it is **not** acceptable once untrusted inputs or customer audio are processed.
- **Doesn't solve:** the **Cloudflare Access service token** the worker needs to reach the edge. It must still come from a Salad environment variable, so it's visible to the provider and to project readers. It's perimeter-only: it reaches the mTLS listener, which still requires the enrolled certificate. Use a dedicated, short-lived token per pilot session, revoke it afterwards, and never reuse the rehearsal token.
- **Latency:** in runs 1 and 3 the probe lines were captured within one 30 s log poll. Budget about 60 s for enrollment after Running.

## Implementation scope (when approved)
- **Worker** (probe/worker image): generate the key, print the single fingerprint line, poll the enrollment endpoint for a nonce, sign, store the certificate in memory. **New image digest.**
- **Supervisor:** recognize `slipup_enrollment_key` lines under the same instance/machine binding, abort on any conflict, call the permit authorizer.
- **`log-attested` verifyIdentity and verifyInventory adapters**, with tests: replay from an earlier instance, a second key line, a line before Start, a mismatched machine, inventory drift, a consumed permit, and expiry.
- **Group profile:** allow exactly the Access-token environment variables (names pinned) and nothing else. The env values are checked by hash in `matches()`, never logged.
- No change to migrations 008/009 is expected. The attestation fits the existing permit row; confirm during implementation.

## Option C (only if B is rejected)
Mint 32 random bytes per run, store only the SHA-256 in the permit row, and deliver the value through a Salad environment variable set while the group is stopped. It's one-use, valid from Start until the startup deadline, plus the inventory check. Any second attempt aborts the run. **Anyone with project read access during the window could race the real worker**; detection is the double-use abort.

## Decision needed
Approve **B** for the synthetic pilot, or choose C or D. Customer launch still requires working IMDS (or equivalent provider-signed identity) **and** process isolation. Neither is available in-container today.

## Adversarial review (Codex plugin, read-only, 2026-11-26) and revision
Codex recommended **D**. Its findings and how they're addressed:
| Codex finding (severity) | Resolution |
|---|---|
| Any process sharing stdout can register its own key; a JSON payload must not be able to override provider labels (High) | Trust **only** `resource.labels` (provider-set) for group, instance and machine, never fields inside `json_log`. Parse the JSON line strictly (exact keys, single object). In-container key substitution stays a stated residual: it's acceptable only while the container runs exclusively our pinned code on synthetic data. |
| Ordering, pagination, late lines, replay across runs (High) | The worker's line must include the run's **lease UUID**, delivered as a non-secret pinned env var `SLIPUP_PILOT_LEASE`; lines with another lease are ignored. Deduplicate by log event identity. Accept a fingerprint only after a **completeness re-query** at least 30 s after first sighting, with no second fingerprint. The supervisor **keeps watching after issuance**: any later conflicting line revokes the generation and triggers emergency stop. Issuance is fenced on the active generation. |
| Nonce and evidence plumbing: the authorizer needs `keySha256` before releasing the nonce, and the interface lacks machine ID and attestation time (High) | Add a trusted, read-only **attestation record** (run binding + machine ID + attestation time + key hash), written only by the supervisor's DB role. The enrollment service releases the nonce only when a record exists for the requesting key. The worker signs the nonce plus an opaque attestation ID. This may need a small migration (010); to be confirmed during implementation. |
| Timing: `issuedAt` = attestation time means inventory, consume, issue and reply must finish within 60 s (Medium) | Authorize promptly and have the worker poll for the nonce every 2-3 s. If 60 s passes, the run fails closed; there's no re-attestation of the same key. |
| C lets a project reader race the worker; D adds explicit human approval (High) | Agreed: **C stays rejected.** |

**Revised recommendation (Claude): B with D's operator gate for the first pilot.** The supervisor proposes `{instance_id, machine_id, key fingerprint, lease}` from provider-labeled logs. The operator confirms the same instance and machine in the Salad portal and approves at a prompt. Only then is the attestation record written. Later runs can drop the human gate once B has been shown to behave correctly.

### Step 4 operator steps

1. Open the exact container group in the Salad portal before starting the rehearsal.
2. At `ENROLLMENT_APPROVAL`, compare the displayed `instance_id` and `machine_id` with the single running instance in the portal. The terminal displays the time available and the local cutoff. Step 4 allows up to 120 seconds and reserves 15 seconds before the startup deadline for re-verification. With 15 seconds or less remaining, the supervisor retires without prompting.
3. If both IDs match, type the first 16 hex characters of the displayed fingerprint exactly and press Enter. A wrong answer or timeout retires the run. After a correct answer the supervisor rechecks inventory and the complete log window before authorizing enrollment.

**Trade-off vs Codex's pure D:** the same provenance and residual risks as D, but the verification is automated and repeatable, with the human gate kept for the first real enrollment. **Trade-off vs IMDS:** the evidence is unsigned. Log provenance plus in-container trust is weaker than a provider-signed token, so it's **never acceptable for customer audio**.
