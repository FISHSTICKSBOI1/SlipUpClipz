# Cloud AI production operations

## Architecture and current state

Desktop Cloud AI uses authenticated HTTPS through `electron/cloudAiClient.ts` and `electron/cloudAiAuth.ts`. The 05-owned Netlify entrypoints in `netlify/functions/cloud-ai.cjs` and `netlify/functions/cloud-ai-maintenance.cjs` compose the 01 runtime in `netlify/lib/cloud-ai/runtime.cjs`. The API entry verifies bearer identity, resolves the account and passes account ID and scopes to the runtime. The runtime enforces account scope and consent and uses Postgres for jobs, credits, outbox, and encrypted private media. See `netlify/lib/cloud-ai-entry.cjs`, `netlify/lib/cloud-ai/http.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, and `netlify/lib/cloud-ai/pg/private-audio.cjs`.

**The production GPU path is disabled.** The deployed API composition supplies no provider and the runtime defaults to an unavailable provider that reports `capacity_unavailable`. The checked-in desktop build config also has `enabled: false`. API health reflects entry initialization and can return OK without testing DB access or GPU readiness. See `build/cloud-ai/production.json`, `netlify/functions/cloud-ai.cjs`, `netlify/lib/cloud-ai-entry.cjs`, and `netlify/lib/cloud-ai/runtime.cjs`.

## Configuration and preflight

| Settings | Use |
| --- | --- |
| `CLOUD_AI_ENABLED`, `CONTEXT`, `CLOUD_AI_ALLOW_NONPROD` | 05 owns the kill switch. The API and scheduler require exact `true` to run. Outside production the additional nonproduction opt-in must also be `true`. |
| `AUTH0_ISSUER`, `AUTH0_AUDIENCE`, `CLOUD_AI_ALLOWED_ORIGINS` | API issuer must be HTTPS and end in a slash. Configure the expected audience. Origin-bearing requests require an exact HTTPS origin from the comma-separated allowlist. The entry rejects OPTIONS and strips CORS response headers. |
| `CLOUD_AI_DATABASE_URL`, `CLOUD_AI_MIGRATION_DATABASE_URL`, `CLOUD_AI_DB_TLS`, `CLOUD_AI_DB_CA_FILE` | App pool and direct migrator URLs use separate roles. TLS defaults to `verify-full`. The optional CA file is an absolute path. The loopback-only mode is for disposable testing. |
| `CLOUD_AI_DB_POOL_MAX`, `CLOUD_AI_DB_POOL_IDLE_MS`, `CLOUD_AI_DB_POOL_LIFETIME_SECONDS`, `CLOUD_AI_DB_CONNECT_MS`, `CLOUD_AI_DB_STATEMENT_MS`, `CLOUD_AI_DB_LOCK_MS`, `CLOUD_AI_DB_IDLE_TRANSACTION_MS` | Budget connections across warm processes and scheduled invocations. See the database runbook for ranges and defaults. |
| `CLOUD_AI_MEDIA_KEY` | Secret containing canonical standard base64 for exactly 32 bytes. |
| `CLOUD_AI_JOBS_PER_MINUTE`, `CLOUD_AI_ACTIVE_JOBS_PER_ACCOUNT`, `CLOUD_AI_REFERENCE_GRANTS_PER_MINUTE` | Per-account limits default to 10, 3, and 20 respectively. |
| `CLOUD_AI_OUTBOX_RETRY_BASE_MS`, `CLOUD_AI_OUTBOX_RETRY_MAX_MS`, `CLOUD_AI_OUTBOX_STUCK_AFTER_ATTEMPTS` | Defaults are 1,000 ms, 300,000 ms, and 10 attempts. |
| `CLOUD_AI_MAINTENANCE_BATCH_SIZE`, `CLOUD_AI_JOB_METADATA_RETENTION_DAYS` | Defaults are 20 candidates per phase and 90 days for eligible terminal job metadata. |

With the target environment injected through the release secret store, run:

```sh
node -e "const r = require('./netlify/lib/cloud-ai/runtime.cjs').validateCloudAiConfig(); console.log(JSON.stringify(r)); process.exitCode = r.ok ? 0 : 1"
```

The I/O-free check reports fixed error codes for DB URL, TLS settings, limits, media key, retry, and maintenance. Separately verify TLS trust, credentials, DB reachability and schema, and decryptability of retained media through an authorized check. Validate entrypoint auth configuration separately and run `node scripts/check-cloud-ai-config.mjs` for the desktop build config. Sources are `netlify/lib/cloud-ai/runtime.cjs`, `netlify/lib/cloud-ai/database-config.cjs`, `netlify/lib/auth/cloud-ai-policy.cjs`, `netlify/lib/cloud-ai-entry.cjs`, `netlify/lib/cloud-ai/pg/rate-limits.cjs`, `netlify/lib/cloud-ai/pg/events.cjs`, and `scripts/check-cloud-ai-config.mjs`.

## Database provisioning and migrations

1. Provision dedicated PostgreSQL 17 and have a separate administrator run `db/cloud-ai/production-bootstrap.sql` using psql with `ON_ERROR_STOP`. Provision separate credentials for `cloud_ai_migrator` (schema and history owner), `cloud_ai_app` (bounded runtime grants), and `cloud_ai_gpu_controller` (shared capacity grants for a future composition). Keep catalog and consent writers separately scoped. The current media broker confirms erasure in Postgres. External storage would require a separately authorized erasure confirmation path.
2. Take a recoverable backup. Run `node netlify/lib/cloud-ai/pg/migrate.cjs --plan` with the direct migrator connection. Plan is read-only and uses the migration advisory lock. Check applied history and pending order before applying. The reviewed production manifest is **001 → 003 → 005 → 006 → 013 → 014 → 015 → 016 → 017 → 018 → 019 → 020**. Keep 005 and 006 together. Migration 014 ships under `netlify/lib/cloud-ai/pg/migrations/`. Pilot histories use a separate manifest.
3. Quiesce old event writers and transport workers for the 016-to-017 transition. Quiesce older payment intake writers before deploying the capped runtime. Run `node netlify/lib/cloud-ai/pg/migrate.cjs --apply` from the same reviewed build, then rerun plan and require no pending changes. The runner checks pinned SHA-256 bytes and applied order and commits pending SQL and history in one transaction under the advisory lock.
4. Stop on drift, missing predecessors, or untracked populated schema. Recover the reviewed artifact or escalate for a forward migration. A failed apply rolls back its transaction. For a committed migration, the recovery choices are a reviewed forward fix or an isolated restore and reconciled cutover. The runner implements no down migrations.

See `netlify/lib/cloud-ai/pg/migrate.cjs`, `db/cloud-ai/production-bootstrap.sql`, and the detailed [production database runbook](CLOUD_AI_PRODUCTION_DB.md).

## Scheduled maintenance

Keep the implemented five-minute cadence as the starting recommendation. Review run duration, batch saturation, and overdue work before tuning. The schedule invokes `runCloudAiMaintenance` with a 25-second cooperative abort signal. Maintenance settles expired or consent-invalid jobs, releases terminal executions with no dispatch marker, fences and erases due references and outputs, erases terminal job text, scrubs eligible job metadata, completes eligible account deletions, prunes submission records, and tracks overdue deletions and stuck outbox events. If a job was dispatched, occupancy requires provider reconciliation. Media access checks enforce eligibility before physical cleanup runs.

Each phase commits independently. Row locks, `SKIP LOCKED`, state rechecks, and durable fences let overlapping or interrupted runs continue without repeating settlement or reopening an erased write. Abort is checked between phases and individual settlements. Check subsequent runs for convergence after a timeout. See `netlify/functions/cloud-ai-maintenance.cjs`, `netlify/lib/cloud-ai-maintenance-entry.cjs`, `netlify/lib/cloud-ai/runtime.cjs`, `netlify/lib/cloud-ai/pg/maintenance.cjs`, and `netlify/lib/cloud-ai/pg/events.cjs`.

## Alerts and response

| Signal | Operator response |
| --- | --- |
| `deletion_overdue` | At 24 hours pending, maintenance marks the request and emits a count for newly marked requests. Inspect pending deletion state, undispatched versus dispatched occupancy, and unfinished erasure or scrub work in the restricted DB. Rerun maintenance after fixing the blocker and confirm completion. |
| `outbox_consumer_stuck` | Follow the reset procedure below. Later events sharing the affected ordering key can be held. |
| Capped reversal | `reversal_applications.capped` is durable evidence, including caps to zero. Reconcile requested and applied amounts against the verified purchase and all prior applications. Escalate historical over-cap cases to payment reconciliation. A dedicated cap alert is unimplemented. |
| `ledger_invariant` | Settlement could not update the expected hold and its transaction rolls back. Escalate and reconcile reservations, job state, account balance, and holds before retrying. A dedicated ledger alert is unimplemented. |
| `database_unavailable` or `storage_unavailable` | Investigate the DB or broker using the incident steps below. Public responses can normalize internal errors, and current API logging retains status and duration. Dedicated DB/storage alert routing is unimplemented. |

**Open 05 alert wiring gap.** The scheduled wrapper passes a no-op telemetry sink. Its allowlist drops overdue/stuck counters, so a successful wrapper response cannot confirm that those queues are clear. Alert markers commit before best-effort delivery and survive repeat runs. Wire the fixed records and durable backlog counters into restricted operator monitoring. Until then, use a trusted runtime summary or authorized DB reads to assess backlogs, even if no alert arrived. See `netlify/lib/cloud-ai-maintenance-entry.cjs`, `netlify/lib/auth/cloud-ai-policy.cjs`, `netlify/lib/cloud-ai/telemetry.cjs`, `netlify/lib/cloud-ai/pg/events.cjs`, `netlify/lib/cloud-ai/pg/purchases.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, and `netlify/lib/cloud-ai/http.cjs`.

### Stuck outbox incident

1. In a trusted server-side invocation, inspect `runtime.consumerEventState({ consumer, eventId })` for the registered consumer (currently `entitlements`), attempts, error code, and timestamps. Investigate the failed transaction or dependency and check for a committed receipt before replay. This operator interface is exposed by the runtime library.
2. After fixing the cause, call `runtime.resetStuckEvent({ consumer, eventId, operator })`. Use an opaque operator identifier, 1–64 ASCII letters, digits, underscores, periods, colons or hyphens, starting with a letter or digit. `{ reset: true }` clears the delivery block and records the operator and DB time. A repeat reset returns false and preserves the audit stamp.
3. Start a fresh `readOutbox` scan at a null cursor and process the original event ID through `withOutboxReceipt`. Confirm callback changes, receipt, and acknowledgement commit together and later events on the ordering key progress. The stuck alert marker survives reset, so track durable state if the same event gets stuck again.

See `netlify/lib/cloud-ai/runtime.cjs`, `netlify/lib/cloud-ai/pg/events.cjs`, and [domain event delivery](CLOUD_AI_PRODUCTION_DB.md#domain-event-delivery).

## Credit ledger operations

Admission commits the reservation, job, and initial outbox work together. Success captures the held cost and debits balance. Failed or canceled settlement releases the hold. Settlement serializes against the same account and job, uses one terminal ledger identity per job, and preserves `0 <= held <= balance`. After ambiguous commit, reconcile and retry with the original operation key.

Reversal reasons share the original grant's cap. Compare `purchase_reversals.credits` with `reversal_applications.applied_credits` and `capped`. `applyCumulativeRefund` requests only the increase above previously recorded refund targets, including pending or capped requests. Equal targets are idempotent, lower targets are rejected, and pre-grant reversals can remain pending until the verified grant commits. The default `debt` policy protects holds, records a shortfall, and freezes new spending. `clamp` claws back available credits without recording shortfall debt. Production payment intake composition and policy approval remain pending. See `netlify/lib/cloud-ai/runtime.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, `netlify/lib/cloud-ai/pg/purchases.cjs`, and `db/cloud-ai/production-migrations/020_purchase_reversal_cap.sql`.

## Account data deletion

`DELETE /cloud-ai/account/data` returns HTTP 202 with a durable request ID and state. Repeat DELETE returns the same ID. New job admission, reference grant and staging, and output access are blocked. Maintenance settles jobs, removes media and text, scrubs eligible metadata, and commits completion with `data.deleted`. Unreconciled provider occupancy can keep the request pending. Ledger, purchase, and consent records remain, along with minimal job tombstones and write fences. The Auth0 login is outside this deletion flow. After scrub, job metadata, exact-key lookup, and audio return 404. See `netlify/lib/cloud-ai/http.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, and `netlify/lib/cloud-ai/pg/maintenance.cjs`.

## Other incident playbooks

- **DB outage or ambiguous commit.** Check runtime pool saturation, TLS and credentials, DB availability and lock/statement timeouts, then inspect migration history. Exercise an authorized DB-backed request and maintenance after recovery. Reconcile job, ledger, and outbox state before replaying the same idempotency key or purchase/event ID. The repository retries serialization failures and deadlocks up to two times and maps other DB failures to `database_unavailable`. See `netlify/lib/cloud-ai/database-config.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, and `netlify/lib/cloud-ai/pg/events.cjs`.
- **Storage failures.** Inspect DB availability, media-key compatibility, expiry, and durable write/erasure fences. Confirm media access or erasure through the broker and maintenance before marking the incident resolved. See `netlify/lib/cloud-ai/pg/private-audio.cjs` and `netlify/lib/cloud-ai/pg/maintenance.cjs`.
- **Suspected double charge.** Correlate the account, original job key, job ID, reservation and settlement rows, or canonical purchase line and delivery IDs. Check whether distinct keys created distinct jobs and whether the apparent second debit is a hold. Reconcile payment events and receipts with the verified source. Use the verified reversal or cumulative refund path for payment corrections once intake is wired. Escalate any ledger mismatch before changing balances. See `netlify/lib/cloud-ai/pg/repository.cjs`, `netlify/lib/cloud-ai/pg/purchases.cjs`, and `netlify/lib/cloud-ai/pg/events.cjs`.
- **Leaked media key.** Disable entrypoints, restrict access to ciphertext and backups, and identify the exposed scope. The runtime accepts one key and derives its telemetry hash key from it. Dual-key reads, key versioning, and online re-encryption are unimplemented. Before installing a replacement key, agree on a reviewed preservation or erasure procedure for existing ciphertext and affected backups. A configuration swap alone leaves old ciphertext unreadable by the new key and changes account log hashes. Verify expected media access and erasure behavior before reactivation. See `netlify/lib/cloud-ai/runtime.cjs`, `netlify/lib/cloud-ai/pg/private-audio.cjs`, and `netlify/lib/cloud-ai/telemetry.cjs`.
- **Disable Cloud AI.** Have 05 set `CLOUD_AI_ENABLED=false` and verify the effective deployed environment. Confirm API/health return 503 and scheduled calls report `skipped: disabled` in production. The flag gates both entrypoints and does not drain in-flight requests or perform erasure. If maintenance must continue, arrange an authorized separate runtime invocation and reconcile pending work before enabling again. See `netlify/lib/cloud-ai-entry.cjs`, `netlify/lib/cloud-ai-maintenance-entry.cjs`, and `netlify/lib/cloud-ai/runtime.cjs`.

## Backup, restore, and remaining production work

Expect encrypted backups with WAL/PITR and an isolated restore rehearsal. Deployment backup policy, retention, recovery-point and recovery-time targets are pending 05 decisions. Secure media-key recovery separately and include restored copies in deletion handling. Keep writers and consumers paused until migration checksums, ledger/holds, pending reversals, deletion and media fences, receipts, outbox leases and external payment/provider state reconcile. Preserve operation identifiers and verify that restore has not resurrected access to previously erased media before reopening. These are operator procedures based on durable state in `netlify/lib/cloud-ai/pg/migrate.cjs`, `netlify/lib/cloud-ai/pg/repository.cjs`, `netlify/lib/cloud-ai/pg/maintenance.cjs`, and `netlify/lib/cloud-ai/pg/events.cjs`. See [database recovery guidance](CLOUD_AI_PRODUCTION_DB.md#ledger-isolation-and-recovery).

Production activation still needs a qualified GPU provider and controller/erasure composition, deployed DB and restore validation, verified payment intake and consumer rollout, monitored maintenance/incident signals, and a reviewed media-key recovery procedure. The checked-in API composition provides neither GPU nor credit intake. Pilot results apply to synthetic fixtures. See `netlify/functions/cloud-ai.cjs`, `netlify/lib/cloud-ai/runtime.cjs`, and [provider security gates](CLOUD_AI_PROVIDER_SECURITY.md).
