# Step 4 attempt 6: diagnosis

Codex wrote this as a read-only diagnosis at medium effort. Its sandbox denied the file write, so Claude saved it and verified the code points.

## Outcome

The worker most likely **rejected a valid `/complete` reply**. The server had already issued and registered a certificate. Later, that certificate's **normal expiry was misclassified as `attestation-drift`**, which raised `ATTESTATION_COMPROMISED`.

The evidence shows no instance or machine change and no second fingerprint.

## A. `enrollment_response_invalid` at 19:55:19, about 3 s after approval

The challenge fields agree with the client:
- group, lease and generation UUIDs;
- an integer epoch-ms deadline;
- a 64-hex nonce;
- the 7-field `proofBinding`.

`machineId` is checked server-side and is not part of the wire binding.

The supervisor kept polling past the 60 s cutoff. That requires a consumed attestation with a registered certificate (`issued` latched), so `/complete` succeeded server-side, and the worker rejected its reply.

**Leading candidate:** the server sets `expiresAt = min(issueAt + 600 000, run deadline)`, rounded down to whole seconds by OpenSSL (`pilot-enrollment.cjs:107`). The worker requires `now_worker < expiresAt <= min(binding.deadline, now_worker + 600 000)` (`salad_enrollment_client.py:234`).

In this run the run deadline was 20:08:06, so the **600 s cap applied**. If the worker's clock trails the Windows issuer's clock by more than the signing and reply latency plus the rounding loss, the upper bound fails.

The e2e test uses same-host clocks and a run deadline only 120 s away, so the deadline cap applies there and the 600 s path with clock skew is never exercised.

**Not confirmed:** `enrollment_response_invalid` is shared by several predicates, and the clock offset was not logged.

## B. Why the alert came about 10 minutes later

The supervisor code (`salad-step3-supervisor.cjs:441-446`), verified by Claude:

```js
if (state.status === 'consumed' && state.issued === true) issued = true
else if (issued) return 'attestation-drift'
else if (now() >= state.expiresAt) return 'enrollment-deadline'
```

- The controller's `issued` is `c.revoked_at IS NULL AND c.expires_at > clock_timestamp()` (`pilot-enrollment-attestations.cjs:68`).
- Once `issued` is latched, the 60 s deadline check is skipped.
- When the certificate expired naturally at about 20:05:19 (about 19:55:19 + 600 s), the next poll at 20:05:33 saw `issued=false` and returned `attestation-drift`. This set compromised=true and raised the ALERT.
- No units or status mismatch was found (migrations 008 and 010 and `getTime()` were checked).
- An API, inventory or database error would have surfaced as `stage=poll` instead.

## C. Minimal fixes (proposed, not implemented)

1. **Issuance ceiling.** For step 4, cap credential lifetime slightly below 600 s, with an explicit clock-skew margin (`pilot-enrollment.cjs:107`, `pilot-enrollment-route.cjs:37-52`). This tightens the cap; the client bounds stay unchanged.
2. **Worker codes.** Fixed, non-sensitive predicate codes in the worker for `/complete` validation: `expiry`, `generation`, `pem`, `json`.
3. **Supervisor classification.**
   - An intact, unissued enrollment that reaches its cutoff ends as `enrollment-deadline`.
   - An intact issued certificate that reaches its **recorded** expiry ends as a normal, non-compromise outcome.
   - Disappearance, unexpected revocation or invalidation, inconsistent state, instance or machine change, or a second fingerprint stay `ATTESTATION_COMPROMISED`.
   - The controller should return the recorded expiry and revocation separately from existence.
4. **Optional.** A server-observed mTLS acknowledgement from the bound peer, so an issued-but-unaccepted credential is retired at the 60 s cutoff instead of living until expiry.

## Tests

**e2e:**
- live timing shape: a Salad-shaped instance UUID, a separate machine label, whole-second expiry, and controlled issuer-ahead clock skew;
- reproduce the old rejection, and show the tightened ceiling passes;
- oversized expiry, a wrong generation and malformed replies still fail.

**Supervisor and PostgreSQL:**
- expiry cases: active/unissued, consumed/unissued, startup clipping, and consumed/issued natural expiry;
- 15 s polls bracketing expiry must retire cleanly with no ALERT.

**Real drift and API errors:**
- real drift still alerts;
- API errors keep `stage=poll`.
