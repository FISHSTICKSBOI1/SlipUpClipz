# Cloud AI production PostgreSQL

## Roles and provisioning

Use a dedicated PostgreSQL 17 database named `slipupclipz_cloud_ai` with a separate administrative owner. An administrator runs `db/cloud-ai/production-bootstrap.sql` once against the new database with psql and `ON_ERROR_STOP`. Provision distinct SCRAM credentials through the database secret-management process and require TLS at the server or managed database endpoint. Limit the three login roles to this database in connection policy.

| Role | Responsibility |
| --- | --- |
| `cloud_ai_migrator` | Owns the `cloud_ai` schema, objects, and migration history. Supply its credential only to the migration process. |
| `cloud_ai_app` | Uses explicit table and column DML grants and narrow SQL functions. The bootstrap revokes database CREATE and TEMP, and the migration preflight verifies that the role cannot create objects in application schemas. Catalog, consent, migration history, and shared-GPU state writes have separate authorities. |
| `cloud_ai_gpu_controller` | Uses the shared-capacity state and the limited job and execution facts granted by migration 006. Supply a separately configured pool to the server-side shared-GPU controller when enabled. |

The three roles have no memberships and own neither the database nor the public schema. Treat the application login as a trusted backend identity with access to the application ledger. Provision consent/catalog writers separately with the grants their duties require. Private reference erasure acknowledgement requires a separate authority with EXECUTE on `cloud_ai.confirm_reference_erasure(text,uuid)`, connected through the repository's existing `confirmReferenceErasure` port after storage confirms deletion.

## Migration procedure

1. Take a recoverable backup and verify the environment and dedicated database owner. Supply the migrator URL and production CA settings through the release secret store.
2. Run `node netlify/lib/cloud-ai/pg/migrate.cjs --plan`. It connects with the migrator role, acquires the migration advisory lock in a read-only transaction, and reports applied and pending names. Compare the pending list with the release manifest.
3. Run `node netlify/lib/cloud-ai/pg/migrate.cjs --apply` from the same reviewed build. The runner verifies the role and schema, serializes on the same transaction advisory lock, and atomically commits pending SQL and SHA-256 history. Run the plan again and require an empty pending list before starting the new app version.
4. Escalate a manifest or history mismatch before any further SQL. Restore the reviewed artifact if its bytes changed. An existing database is eligible only with a checksum-matching prefix of the production history, which can include the existing tracked 001 baseline. An untracked populated schema or pilot history requires a separately reviewed migration.

The production manifest is 001, 003, 005, 006, and 013 through 020. Migrations 005 and 006 run together so the application never observes the temporary state-write grant from 005. Migration 013 adds Auth0 subject resolution, account deletion requests, and purchase-keyed intake. Migrations 014 and 015 add encrypted media and speaker attestation. Migration 016 adds durable reference-grant limits, erasure state, job tombstones, and domain events. Migration 017 adds pull subscriptions and overdue-deletion alert markers. Stop 016 event writers and transport workers before applying 017, then start the updated runtime. Migration 018 adds outbox receipts with SELECT and INSERT privileges for the app role. Migration 019 adds outbox consumer failure tracking. Migration 020 adds cumulative refund targets, chargeback dispute IDs, reversal ordering, and capped flags. Stop previous payment intake writers before deploying the capped runtime so every active writer uses the same cap. Pilot controller, host registration, and enrollment SQL use the isolated manifest. Append future reviewed, forward-only migrations with increasing versions and pinned file digests. The runner rejects SQL containing TRUNCATE, DELETE FROM, or DROP other than the DROP NOT NULL column operation. It refuses unreviewed SQL bytes, missing predecessors, or a different applied order.

## Environment

| Variable | Purpose |
| --- | --- |
| `CLOUD_AI_MIGRATION_DATABASE_URL` | Direct PostgreSQL writer URL, available only to manual or CI migrations. Use a percent-encoded password and the fixed migration login and database name. |
| `CLOUD_AI_DATABASE_URL` | Transaction-pooled PostgreSQL URL for the Netlify runtime and the application login. |
| `CLOUD_AI_DB_TLS` | Defaults to `verify-full`, which checks the chain and target hostname or IP. `loopback-only` permits plaintext at literal `127.0.0.1` or `::1` for disposable tests. |
| `CLOUD_AI_DB_CA_FILE` | Optional absolute path to a trusted PEM CA bundle. If absent, Node uses its default trust roots. |
| `CLOUD_AI_MEDIA_KEY` | Canonical standard base64 encoding of exactly 32 bytes for the private-media broker. |
| `CLOUD_AI_DB_POOL_MAX` | Max connections per application process. Default 8, range 1–32. Set against the database budget across all app instances. |
| `CLOUD_AI_DB_POOL_IDLE_MS` | Idle connection retention. Default 10000, range 1000–60000. |
| `CLOUD_AI_DB_POOL_LIFETIME_SECONDS` | Connection rotation. Default 300, range 30–3600. |
| `CLOUD_AI_DB_CONNECT_MS` | Connection and pool acquisition limit. Default 5000, range 100–30000. |
| `CLOUD_AI_DB_STATEMENT_MS` | Server statement timeout. Default 10000, range 100–60000. |
| `CLOUD_AI_DB_LOCK_MS` | Server lock wait timeout. Default 3000, range 50–30000, at most the statement limit. |
| `CLOUD_AI_DB_IDLE_TRANSACTION_MS` | Server idle-in-transaction timeout. Default 10000, range 100–60000. |
| `CLOUD_AI_JOBS_PER_MINUTE` | Successful new job admissions per account in a rolling 60-second window. Default 10. |
| `CLOUD_AI_ACTIVE_JOBS_PER_ACCOUNT` | Concurrent active jobs per account. Default 3. Unreconciled provider occupancy still counts toward admission capacity. |
| `CLOUD_AI_REFERENCE_GRANTS_PER_MINUTE` | New reference grants per account in a rolling 60-second window. Owner-approved initial default 20, configurable after abuse review. |
| `CLOUD_AI_JOB_METADATA_RETENTION_DAYS` | Days from terminal settlement before eligible job details are scrubbed. Owner-approved initial default 90, configurable after privacy review. |
| `CLOUD_AI_MAINTENANCE_BATCH_SIZE` | Maximum candidates per maintenance phase per run. Default 20, maximum 100. |

The URL format is `postgresql://user:password@host:5432/slipupclipz_cloud_ai`. Connection URL queries and fragments are rejected. Connections set `application_name` to `cloud_ai_runtime` or `cloud_ai_migration`. The runtime applies search path and the three PostgreSQL timeouts through `SET LOCAL` after each BEGIN. It uses transaction advisory locks and unnamed queries. The direct migrator supplies startup settings with a 60-second statement limit, 15-second lock wait, and 30-second idle-in-transaction limit. Existing loopback tools use their private configuration and legacy entry point. Injected pools, including the shared-GPU controller pool, are trusted composition inputs. Construct them with equivalent connection limits and TLS, and use the runtime configuration's client for transaction-pooled application connections.

05 can call `validateCloudAiConfig(env)` from `runtime.cjs` for local preflight. It returns `{ ok: true }` or `{ ok: false, errors }`. Validation parses the database URL and TLS settings, checks the media key and optional limits, and performs no file or network I/O. A successful result leaves certificate contents, credentials, database reachability, and media-key compatibility with existing ciphertext to runtime checks.

| Preflight code | Setting to inspect |
| --- | --- |
| `database_url_required`, `database_url_invalid` | `CLOUD_AI_DATABASE_URL`, including the application login, password, host, and database name. |
| `database_tls_invalid` | `CLOUD_AI_DB_TLS` and `CLOUD_AI_DB_CA_FILE`. |
| `database_limits_invalid` | Pool, connection and PostgreSQL timeout variables in the table above. |
| `media_key_required`, `media_key_invalid` | `CLOUD_AI_MEDIA_KEY`. |
| `capacity_limits_invalid` | Job, active-job and reference-grant limits. |
| `outbox_retry_invalid` | Retry base, maximum and stuck-attempt threshold. |
| `maintenance_limits_invalid` | Maintenance batch size and job metadata retention. |

## Ledger, isolation, and recovery

- Admission locks the account row before checking available credits or key replay, then serializes global capacity and locks the reference and consent. The reservation, job, secrets and dispatch outbox row commit together.
- Settlement reacquires the account, capacity, consent, and job locks and checks the current job state. Capture and release compete for the same job and reservation. The locked account and database checks enforce `0 <= held <= balance`. A unique ledger entry permits one terminal settlement per job.
- Grant and reversal lock the canonical vendor purchase line first, then the account. At READ COMMITTED, statements after the lock see an earlier transaction's commit. Unique event and delivery identities handle replay and reject conflicting reuse. Reversal applications and ledger entries commit with the balance change. A reversal can claw back available credits and record debt for any shortfall, preserving existing holds and freezing new spending. The store fulfillment path uses the same line lock plus its fulfillment row lock and retains acknowledgement before grant.
- The repository runs these operations at READ COMMITTED and retries SQLSTATE `40001` and `40P01` up to two times. No provider, payment, or storage I/O runs inside these retries. When a connection drops around COMMIT, reconcile with durable identifiers and replay the same operation key.
- The outbox commits one row per job and operation. Workers claim using `SKIP LOCKED`. An expired lease makes the row available again, and a stale acknowledgement cannot complete a reclaimed lease. Delivery can repeat after a crash. Settlement releases an undispatched claim under the same job lock used to mark dispatch. An execution with a dispatch marker requires provider reconciliation before releasing occupancy. Provider execution IDs, terminal evidence and durable write IDs fence side effects.

Take encrypted backups with WAL/PITR coverage and rehearse restoring into an isolated database. Verify migration history, account balances, holds, ledger entries, pending reversals, execution evidence, and outbox leases. Preserve credit event identities and external execution/object IDs across recovery. Before resuming workers after a restore, reconcile with payment sources, provider occupancy, and retained objects. Confirm application access, retention, recovery point, and recovery time with the operator.

## Verified identity and account deletion

Section 05 supplies the repository's `resolveAccount` to `verifyBearer` and composes `const handleCloudAi = createVerifiedCloudHandler({ service, enabled: true })`. Call it with the event and the verified `{ accountId, scopes }`. It requires generation scope on job and reference routes and scopes exact-key job lookup to the verified account. The separate token handler remains available for pilot and offline callers.

Account deletion returns HTTP 202 with a durable request ID, the current `requested` or `completed` state, and `retained: ["ledger", "purchase", "consent"]`. Repeating DELETE returns the same ID. The request blocks new admissions, reference grants and staging, and output access. Maintenance settles active jobs, erases reference and output payloads and job text, and scrubs job metadata. Completion and the `data.deleted` event commit together. Unknown provider occupancy keeps a request pending until the provider reconciles. Consent and audit, purchase, and ledger records retain their links. Job tombstones preserve job ID, account ID, terminal status, and cost for ledger integrity. Empty write fences preserve write identities across retries. Job metadata, exact-key lookup, and audio routes return 404 after the scrub.

05 can schedule `runCloudAiMaintenance(env, { now, signal, telemetry })` from `runtime.cjs`. By default it uses the current clock and returns counters for settled jobs, repaired terminal undispatched executions, erased references, outputs and text, scrubbed jobs, completed deletions, and pruned submissions. Each phase commits independently, so subsequent runs resume from durable state. Abort is cooperative between phases and between individual settlements. Keep scheduling runs to clear batches and retry interrupted work. Settlement erases prompt and reference text. The next eligible maintenance batch erases any legacy text left on terminal jobs. Media access checks enforce expiry even when physical erasure takes a later run.

The production handler and maintenance entry point each emit a fixed structured record with `route`, `status`, `errorCode`, `durationMs`, `accountIdHash`, and `jobId`. The account hash uses a domain-separated key derived from the media key. The handler includes a job ID only after a successful authorized response. Operators can inject a `telemetry` sink, with JSON logging as the default.

Maintenance reports `deletionsOverdue` for requests still pending at 24 hours or older and `deletionAlertsRaised` for requests first marked by that run. It emits `{ code: "deletion_overdue", count }` for newly marked requests. Deletion and outbox alert markers commit in one transaction, and overlapping runs claim each alert only once. For `deletion_overdue`, inspect pending requests and their provider occupancy in the restricted database. For `outbox_consumer_stuck`, use `consumerEventState` with the consumer and event ID, resolve the recorded error, then reset the event if needed. The overdue and stuck counts remain visible to runtime callers even if telemetry delivery fails after commit.

The 05-owned Netlify maintenance wrapper currently supplies a no-op telemetry sink and omits overdue and stuck counts from its summary allowlist. Production alert delivery requires forwarding the fixed alert records to an operator sink and surfacing the durable counters.

## Domain event delivery

From a trusted server-side invocation, call `runtime.readOutbox({ consumer: "entitlements", cursor, limit })`. It returns `{ events, nextCursor }`, with 20 events by default and a maximum of 100. Start a scan with a null cursor. Pass the returned opaque cursor unchanged for the next page. A null `nextCursor` ends the scan. The next poll starts a fresh scan so unacknowledged events, including events that committed during paging, stay eligible. Concurrent readers can receive the same event. The library rejects unregistered consumers, foreign cursors, and unknown or foreign event IDs.

For processing in PostgreSQL, call `runtime.withOutboxReceipt({ consumer: "entitlements", eventId }, async tx => { ... })`. Await each parameterized statement through `tx.query(sql, values)` and keep callback work inside that transaction. The callback uses one data statement per call and should avoid external side effects, session state, and nested runtime calls. The runtime serializes concurrent attempts on the subscription row and commits the callback's writes, the receipt, and acknowledgement together. It returns `{ skipped: false, result }` after success or `{ skipped: true }` when an existing receipt is found and acknowledgement is ensured. A failing callback returns `outbox_processing_failed` after rollback. The standalone `ackOutbox` remains available and duplicate acknowledgements succeed without changing state.

After a failed receipt transaction has rejected and rolled back, call `runtime.recordConsumerFailure({ consumer, eventId, errorCode, now })` outside the callback. Supply a fixed code from `outbox_processing_failed`, `database_unavailable`, or `dependency_unavailable`. The optional `now` is the observed failure time in epoch milliseconds and defaults to the current clock. Reuse the observed time for duplicate reports. The return value is `{ attempts, nextAttemptAt, stuck, becameStuck }`. The first delay is the configured base and doubles per counted failure up to the configured maximum. The single serialized report that reaches the threshold sets `stuck: true`, `nextAttemptAt: null`, and `becameStuck: true`. Earlier reports, reports coalesced during a retry window, and reports on an already-stuck event return `becameStuck: false`. After a reset, the report that reaches the threshold again returns `becameStuck: true`. A committed receipt or ack yields `{ attempts: 0, nextAttemptAt: null, stuck: false, becameStuck: false }` without writing failure state.

Each poll excludes that consumer's stuck events and events whose retry time is in the future. A failed event also holds every event later in the same consumer's stream with the same ordering key, including across page boundaries. When backoff expires, the failed event becomes eligible for retry and the hold stays in place until that event is acknowledged, receipted, or reset. `withOutboxReceipt` rejects a deferred, stuck, or held event with `outbox_retry_deferred`. The runtime settings are `CLOUD_AI_OUTBOX_RETRY_BASE_MS` (default 1000), `CLOUD_AI_OUTBOX_RETRY_MAX_MS` (default 300000), and `CLOUD_AI_OUTBOX_STUCK_AFTER_ATTEMPTS` (default 10).

For credit events the ordering key is `payload.purchaseEventId`. A linked `stripe:<dispute_id>:won` re-grant uses the original purchase ID stored in `purchase_events.reinstates_line`, the verified link supplied at intake. Its payload still identifies the re-grant. A re-grant without that link uses its own `payload.purchaseEventId`. Events with a different key or without a key are unaffected by the hold.

`runtime.consumerEventState({ consumer, eventId })` returns null or `{ attempts, nextAttemptAt, stuck, lastErrorCode, firstFailedAt, lastFailedAt, stuckAt, alertedAt, resetBy, resetAt }`. Absent timestamps are null and present timestamps are epoch milliseconds. Trusted operators can call `runtime.resetStuckEvent({ consumer, eventId, operator })` with an opaque identifier of 1–64 ASCII letters, digits, underscores, periods, colons, or hyphens, starting with a letter or digit. It returns `{ reset }`. A successful reset clears the failure count and delivery block and records the operator and database time. Repeating the reset returns `{ reset: false }` and preserves that audit stamp. The alert marker survives reset.

Maintenance reports `outboxStuckByConsumer` and `outboxAlertsRaised`. It commits an alert marker before emitting `{ code: "outbox_consumer_stuck", consumer, eventId }` for each newly marked event. Each event can generate one alert per consumer, including across overlapping runs and operator resets. Telemetry delivery is best effort after the marker commits, and pending stuck events remain visible in the summary.

The envelope is `{ eventId, type, occurredAt, payload }`, with `occurredAt` in epoch milliseconds. Credit payloads carry account and purchase IDs, credits, and the grant ID or reversal ID and reason. Legacy credit events without a canonical purchase key use the internal purchase UUID. Legacy reversals without a recorded reason expose a null reason. Migration 017 carries forward successful acknowledgements and makes previously unacknowledged credit events eligible again with their original IDs. `data.deleted` and job terminal events are recorded without a subscription. Cloud AI deletion leaves the Auth0 login in place.

## Payment intake and decisions pending sections 04 and 05

The optional `creditIntake` supplies trusted `resolveSku({ source, sku, purchaseEventId, accountId })` and `resolveReversal({ purchaseEventId, reason })` functions. `grantCredits({ purchaseEventId, source, accountId, sku, credits, occurredAt })` uses the canonical purchase ID and epoch-millisecond occurrence time. The SKU resolver supplies the normalized vendor, environment, application ID, product ID, quantity, currency and amount in minor units. The database catalog remains authoritative for new grants. Verified Microsoft Store intake also requires `fulfilled: true` from the resolver. The `dev` source is available only through the loopback dev server and its disposable catalog.

`reverseGrant({ purchaseEventId, reason })` deduplicates by the canonical purchase ID and reason. Its resolver supplies the verified vendor, environment, application ID, owner, positive credits and occurrence time, including for a reversal received before the grant. An unresolved reversal returns `reversal_unresolved` so intake can retry.

`applyCumulativeRefund({ purchaseEventId, cumulativeCredits })` returns `{ reversalId, appliedCredits, duplicate }`. Section 04 computes the cumulative credit target. The ledger requests only the increase over previously recorded refund requests, including pending and capped requests. An equal target returns the last refund reversal ID (or null for the initial zero), zero applied credits, and `duplicate: true`. A decrease or a value outside the nonnegative safe integer range returns `invalid_cumulative_refund`. When intake verifies a refund before the grant, the call returns a pending reversal ID and zero applied credits. The queued reversal applies when the grant commits.

All reversal reasons share the allowance in the original purchase ledger entry. Production records requested credits in `purchase_reversals.credits`, the amount within the allowance in `reversal_applications.applied_credits`, and `capped: true` when the allowance reduces the request, including to zero. The normalized application uses the injected `debt` policy (default, records shortfall and freezes spending) or `clamp` policy (claws back available credits). Migration 020 marks historical capped applications from their stored amounts. Any purchase already over its cap has zero remaining allowance and requires payment reconciliation for historical corrections.

A `stripe:<dispute_id>:won` grant requires the verified `originalPurchaseEventId` from the SKU resolver and the corresponding bare `disputeId` from the chargeback resolver. A chargeback recorded without a dispute ID can reverse credits, while its win stays pending. A matching win can restore at most what that chargeback clawed back or recorded as debt. A full refund already on record blocks a pending win. A win posted earlier has its own grant ledger entry and leaves the original purchase's remaining reversal allowance at zero if the original grant was fully reversed.

- **04** Decide the approved SKU, price and credit catalog, verified ingress and fulfillment, partial refund handling, and the production reversal policy.
- **05** Decide the production provider and activation path, controller and erasure identities, database endpoint, connection budget, and backup/restore targets. The reviewed database manifest supports shared lifecycle state independently of the provider adapter.

Run the isolated production database tests with `SLIPUP_CLOUD_TEST_PG_BIN` pointing to the PostgreSQL 17 binary directory and `node --require ./tests/cloud-ai/use-pilot-config.cjs --test tests/cloud-ai/production-db.test.cjs`.
