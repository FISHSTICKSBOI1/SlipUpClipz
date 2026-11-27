# Step 4 operator approval design

Codex produced this as a read-only design (medium effort, job `task-mwyc3h4g-8os9to`, snapshot `4838948a`). Its sandbox denied the file write, so Claude saved it from Codex's reply; the companion no longer serves that job's result. Citations refer to `4838948a`.

**Recommendation:** Give step 4 operators up to **120 seconds**, ending **15 seconds before the startup cutoff** if that comes first.
- Keep the mandatory 16-hex fingerprint entry.
- Show the full instance and machine IDs on separate copyable lines.
- Keep polling Salad while the prompt is open.
- Require fresh inventory and complete log reads after the answer, before the enrollment permit is activated.

## What the 30-second bounds protect

| Bound | What it protects |
|---|---|
| **Log completeness interval** | The observer requires the exact same event on a later read at least 30 s after first sighting. It validates the provider labels, instance and machine, lease, payload shape and timestamps. An absent original event, or a second distinct event, fails closed. Saturated log ranges must be subdivided within the query cap, or the read fails. Salad can still ingest an event after a successful read. `log-attestation.cjs:94-152` |
| **Operator approval window** | Bounds how old the displayed decision can get, how long the system waits idle for the owner, and how long the prompt pauses provider polling. The prompt is clipped to the remaining startup and run time, uses an abortable TTY read, and rechecks monotonic expiry and remaining startup time after input. A timeout or wrong input retires before generation registration or permit creation. `salad-step3-supervisor.cjs:373-435,454-472`; `log-attestation.cjs:155-177` |
| **Guard heartbeat freshness** | The control host requires the guard heartbeat to be under 30 s old and the emergency marker to be absent. The supervisor's own 10 s heartbeat timer keeps running while the prompt is open. PowerShell independently watches for a stale or missing heartbeat. These clocks stay independent of approval. |

**Possible changes while the owner waits** (hypotheses, not findings about attempt 4):
- the group could stop or change profile;
- it could gain another instance;
- it could be reallocated to another instance or machine;
- a process restart could emit a new fingerprint;
- an earlier line could become visible late.

The current code checks inventory every 15 s and logs every 30 s outside the prompt.

## What happens between approval and issuance

1. **Before the prompt:**
   - The controller reserves the exact lease, group, generation and deadlines.
   - The watchdog atomically consumes the one-shot Start claim before the single Start request.
   - The worker generation row is registered only after the operator answers, and the waiting route denies enrollment.
   - So a longer prompt grants neither a second Start nor a replacement binding.
2. **After the answer** (`salad-step3-supervisor.cjs:428-435`):
   - `prepareGeneration` runs first.
   - Then a fresh group and instances read: the same profile, current supervision, and the same single running instance and machine.
   - Then a full re-read of the log window, which must return the original fingerprint from the original event.
   - Only then does `controller.approve` run, within the startup time.
   - Drift at this point can leave a generation row for retirement, but no active permit. Migration 011 fences generation insertion.
3. **Challenge release:**
   - It checks the guard, then the active attestation and an unused permit bound to the P-256 key digest and the exact run.
   - The approval transaction creates both records and starts the **60 s** enrollment clock, clipped at startup.
4. **Completion and issuance:**
   - Proof of possession and the trusted attestation, the guard check, and a fresh inventory with the same profile, instance and machine.
   - The permit is consumed exactly once. There is no automatic reissue.
   - Migration 011 requires a consumed, unexpired attestation; an active generation and lease; a matching pin and SPKI; and no prior certificate.
   - Expiry is capped at **min(issue + 10 min, run deadline)**.
5. **After approval:** polling continues, and drift closes the attestation and invalidates the generation before Stop.

## Options

| Option | Assessment |
|---|---|
| **120-180 s plus final re-verification** | Preserves the authorization checks, the database fences and the deadlines. Monitoring should continue during the prompt. Use 120 s to limit the added idle time and leave worker polling margin. The worker polls for at most 5 min, or until the startup cutoff. |
| **Copyable IDs and a typed instance prefix** | Use copyable full-ID lines and ask the owner to compare both in the portal. Typing a prefix visible in the terminal adds little and creates another chance for a typo. |
| **Advance "ready" acknowledgement** | Use a preparation instruction instead. A blocking gate wastes startup budget. |
| **Visible countdown** | Show the available seconds when the prompt opens. Defer live redraws, which can interfere with Windows readline. |
| **Retry on typo** | Possible with the same deadline, binding and checks, but keep a single attempt for this change. |
| **Re-prompt after replacement** | No. Retire on drift. |

## Exact changes and tests

- **Supervisor** (`salad-step3-supervisor.cjs:373-449,454-472`):
  - Allow trusted step 4 composition to select up to `120_000` ms; keep the 30 s default and the step 3 cap.
  - Use `min(configured, startupRemaining() - 15_000)`, and skip the prompt if that is not positive.
  - Keep a fixed monotonic prompt deadline.
  - While waiting, run one sequential monitor with the existing inventory and log checks at the existing cadences, using the original binding and observer. Cancel on drift, guard loss, interruption or expiry.
  - Join or fence monitor I/O before confirmation. Treat drift as fatal even when the correct answer arrives concurrently.
  - Keep `prepareGeneration`, then inventory, then complete logs, then `approve`.
- **Composition and TTY** (`pilot-step4-control-host.cjs:399-401`, `log-attestation.cjs:155-177`):
  - Pass `approvalTimeoutMs: 120_000` for live step 4.
  - Display the full IDs and the budget; keep the exact 16-hex input.
  - Suppress poll printing while readline owns the terminal.
  - Update the operator steps in `docs/CLOUD_AI_WORKER_ENROLLMENT_FALLBACK.md:54-66`.
  - Keep the 16 min startup and +2 min run windows.
- **Supervisor and console tests** (`log-attestation.test.cjs`, `salad-step4.test.cjs`):
  - Approval after 30 s; the 120 s and shortened-startup boundaries; no prompt with 15 s or less left.
  - Wall-clock changes, wrong input, interruption.
  - Drift during input and after a correct answer, including a concurrent result: group or profile, instance or machine, a stopped or extra instance, guard loss, a missing original event, a late conflicting event, incomplete pagination.
  - Assert that no challenge is available on those paths, and that fresh reads happen after the answer.
  - A fake-provider console test for copying IDs, input during polling and emergency cancellation.
- **Control-host and PostgreSQL tests:**
  - Challenge denial while input is pending, and after registration but before approval.
  - Delayed approval with the worker polling cap.
  - At most one consume and one certificate, plus expiry and invalidation.
  - A late conflict that fences the generation before Stop.
  - The 60 s enrollment ceiling and the certificate cutoff.
