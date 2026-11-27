# Step 4 attempt 5: enrollment failure diagnosis

Codex wrote this as a read-only diagnosis at medium effort. Its sandbox denied the file write, so Claude saved its reply here and checked the code references.

## Finding

The worker treated one failed `/challenge` poll as fatal and exited at 02:38:35Z, which was 74 s after enrollment started and **before the operator approved**. The supervisor then opened the 60 s permit window with no worker left to use it.

## Evidence

Salad container log for the instance: `forwarders_ready` at 02:37:21Z, then the fingerprint line at 02:37:21Z, then `enrollment_failed code=enrollment_network_failed` at 02:38:35Z.

## Did the worker reach the listener?

Very likely, for the earlier polls.

- Each poll has a 4 s budget, and the worker sleeps 2.5 s and polls again only after an exact `403 pilot_enrollment_denied`.
- A failure on the first poll would have ended enrollment by about 02:37:25Z, so roughly 11 to 29 earlier polls were answered with 403.
- The waiting route answers 403 without touching PostgreSQL (`pilot-enrollment-route.cjs:114-115`). Claude verified this.

## What can turn one request into `enrollment_network_failed`

Any exception inside `_post` produces this code (`salad_enrollment_client.py:64-102`):

- a local connection to the cloudflared forwarder that fails or stalls;
- edge, WebSocket or Access setup latency, or a reset (each poll opens a fresh connection);
- delivery through the Windows connector, or its loopback dial;
- a TLS error;
- a reset or premature EOF;
- the 4 s wall-clock budget running out.

## Ruled out

- **Rate limit.** The route allows 6 requests per 10 s per key and answers a breach with 429, which takes the `enrollment_challenge_failed` path instead. Claude verified the constants.
- **A persistent token, route or CA misconfiguration.** The earlier polls were answered.
- **The approval prompt itself.** `readline/promises` yields to the event loop. The failure came about 18 s after the prompt opened, which fits poorly.

## Not distinguishable from the evidence

Which hop failed: forwarder, edge/Access, connector, TLS, or timeout. Forwarder output is discarded, and no listener or connector logs exist, by design.

## Smallest fix (safeguards preserved; not a timeout increase)

1. **Retries.** Allow a small consecutive transient-failure budget on `/challenge` only, for example 2 retries. Reset the count after a valid pending 403. Each attempt stays inside the existing startup deadline. TLS verification failures, unexpected HTTP responses and every `/complete` failure stay terminal.
2. **Sanitized fixed-enum worker sub-codes.**
   - Phases: `connect`, `tls`, `http_write`, `http_read`.
   - Outcomes: `timeout`, `refused`, `reset`, `eof`, `tls_verify`, `http_status`.
   - No raw exceptions, headers, bodies, keys, tokens or URLs.
3. **Optional listener counter.** A fixed-format count of challenge requests and outcomes on the listener, so the next run can tell whether a request reached the handler.

**Unchanged:** the 4 s request budget, the 2.5 s cadence, freshness, generation fencing, certificate caps, the one-shot Start and both deadlines.

## Tests needed

**Offline:**
- pending, then one transient failure, then pending, then success;
- repeated failures up to the retry cap;
- the startup deadline;
- terminal TLS and HTTP failures;
- no retry after an ambiguous `/complete` failure.

**Real loopback TLS:**
- hold the approval prompt open and confirm 403s keep arriving;
- inject one reset before approval.

Finally, assert that the existing approval, issuance and fencing limits still hold.
