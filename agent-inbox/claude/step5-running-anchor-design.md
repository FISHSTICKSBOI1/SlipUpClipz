# Step 5 running-anchored windows: design and adversarial review

Codex wrote this as a read-only design plus an adversarial follow-up, both at medium effort. Its sandbox denied the file writes, so Claude saved them here with Claude's review. Snapshot: `2aa1acd0`.

## Agreed design (Codex proposal, Claude-reviewed)

| Clock | Rule |
|---|---|
| **Prepare** | Record `preparedAt` and a Create/Run **admission** expiry (proposed 30 min). The first-digest `pending` time falls here. `SLIPUP_PILOT_STARTUP_DEADLINE_MS` is pinned at Create, for example `preparedAt + 55 min`, and becomes only a static worker retry ceiling. The env comparison by hash stays exact. |
| **H: hard ceiling** | Run admission + 25 min (proposed). Immutable, armed in the independent guard **before** Start, and stored in the existing `binding.deadline`. The guard's absolute backstop becomes **H**, instead of today's deadline + 15 min. Setup is bounded separately (about 3 min). |
| **S: Start** | Recorded just before the single `/start` POST, after the durable one-shot Start claim. |
| **R: Running anchor** | Latched once: the first authenticated inventory showing the exact group Running with exactly one Running instance, after S, with the guard current. Records control-host wall and monotonic time, and the instance and machine IDs. Provider timestamps are diagnostic only. |
| **A: attestation and enrollment cutoff** | `min(R + 5 min, H)`. Evidence acceptance and enrollment are allowed only while strictly before A. Operator budget is `min(120 s, A − now − 15 s)`. The DB permit expires at `min(A, approvedAt + 60 s)`. The 30 s completeness check and the post-answer re-reads are unchanged. |
| **D: effective run deadline** | `floor_s(min(H, A + 2 min))`, used for execution, result acceptance and retirement. The certificate expires at `min(issueAt + 540 s, D)`. The DB registration fence enforces A and D. H stays in the signed proof binding. |
| **DB** | An appended pilot-only migration stores the anchor (R, instance, machine, A, D) in a one-shot transaction under the existing locks. It requires a consumed Start claim and an open reservation. |

**Proposed numbers to confirm in the no-GPU rehearsal:** 30, 25, 5 and 2 minutes. In particular, the 2-minute tail after A must cover the synthetic generation job, including model load.

## Disputed element: the post-R logging challenge

- **Codex's original proposal:** the worker fetches a server nonce after R and prints it in the fingerprint line, so lines emitted before R can never count.
- **Claude's variant:**
  - keep the log-event **lower bound at S**, as today, and move only the upper bound to A;
  - keep the line format unchanged;
  - reasoning: during the pull no container exists to print anything, and every accepted event must still carry the single bound instance and machine labels, the lease, `v=1` and exactly one distinct fingerprint;
  - in attempt 7 the worker printed **4 s before** the first Running observation, so a lower bound of R would reject honest workers, while S does not.

### Adversarial verdict (Codex): **(b) optional hardening for the synthetic pilot**

- **Strongest counter-example: a restart on the same instance between polls.** An earlier incarnation's fingerprint could still match.
  - A second distinct fingerprint causes rejection, and a lost key fails proof of possession.
  - A malicious host that kept the key could enroll only with operator approval.
  - This **already exists in step 4**. The wider window only lengthens how long stale evidence stays eligible.
- **Pre-R log injection with forged outer labels:** no demonstrated way to forge them from stdout alone. A host in control after R could answer the challenge too. These are existing step 4 limitations.
- **Accepted small checks:**
  1. Keep the first-sighting instance and machine fence, and require that exact pair to stay Running on **every** check through result commit.
  2. Require `receive_time <= A`.
  3. No timestamp floor at first sighting, because delayed inventory would reject honest logs.

### Claude correction to the Codex follow-up

Codex suggested requiring an explicit `stream: stdout` label for step 5. **Live Salad records carry no `stream` label**: the attempt 5 extraction printed `undefined` on every line, and `log-attestation.cjs:104` accepts an absent label. Requiring it would reject every honest worker, so **do not add it**.

## Recommended final design (Claude)

The agreed clock design above, with the event window **[S, A]**. Add the two accepted small checks (the same pair Running continuously through result commit, and `receive_time <= A`). The logging challenge is recorded as optional future hardening. The owner must explicitly accept that, as in step 4, evidence printed shortly before the first Running observation is valid.

## Residual risks (unchanged from step 4, synthetic-only)

- Operator approval authorizes the displayed fingerprint; it is not proof of the workload's identity.
- The trust in provider labels and inventory remains.
- The production gates are unchanged: IMDS identity, isolation, and GPU-memory cleanup.
