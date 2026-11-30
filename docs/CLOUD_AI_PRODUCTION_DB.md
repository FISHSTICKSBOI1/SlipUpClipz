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

The production manifest is 001, 003, 005, 006, and 013. Migrations 005 and 006 run together so the application never observes the temporary state-write grant from 005. Migration 013 adds Auth0 subject resolution, account deletion requests, and purchase-keyed intake. Pilot controller, host registration, and enrollment SQL use the existing isolated manifest. Append future reviewed, forward-only migrations with increasing versions and pinned file digests. The runner rejects DROP, TRUNCATE, and DELETE FROM and refuses unreviewed SQL bytes, missing predecessors, or a different applied order.

## Environment

| Variable | Purpose |
| --- | --- |
| `CLOUD_AI_MIGRATION_DATABASE_URL` | Direct PostgreSQL writer URL, available only to manual or CI migrations. Use a percent-encoded password and the fixed migration login and database name. |
| `CLOUD_AI_DATABASE_URL` | Transaction-pooled PostgreSQL URL for the Netlify runtime and the application login. |
| `CLOUD_AI_DB_TLS` | Defaults to `verify-full`, which checks the chain and target hostname or IP. `loopback-only` permits plaintext at literal `127.0.0.1` or `::1` for disposable tests. |
| `CLOUD_AI_DB_CA_FILE` | Optional absolute path to a trusted PEM CA bundle. If absent, Node uses its default trust roots. |
| `CLOUD_AI_DB_POOL_MAX` | Max connections per application process. Default 8, range 1–32. Set against the database budget across all app instances. |
| `CLOUD_AI_DB_POOL_IDLE_MS` | Idle connection retention. Default 10000, range 1000–60000. |
| `CLOUD_AI_DB_POOL_LIFETIME_SECONDS` | Connection rotation. Default 300, range 30–3600. |
| `CLOUD_AI_DB_CONNECT_MS` | Connection and pool acquisition limit. Default 5000, range 100–30000. |
| `CLOUD_AI_DB_STATEMENT_MS` | Server statement timeout. Default 10000, range 100–60000. |
| `CLOUD_AI_DB_LOCK_MS` | Server lock wait timeout. Default 3000, range 50–30000, at most the statement limit. |
| `CLOUD_AI_DB_IDLE_TRANSACTION_MS` | Server idle-in-transaction timeout. Default 10000, range 100–60000. |

The URL format is `postgresql://user:password@host:5432/slipupclipz_cloud_ai`. Connection URL queries and fragments are rejected. Connections set `application_name` to `cloud_ai_runtime` or `cloud_ai_migration`. The runtime applies search path and the three PostgreSQL timeouts through `SET LOCAL` after each BEGIN. It uses transaction advisory locks and unnamed queries. The direct migrator supplies startup settings with a 60-second statement limit, 15-second lock wait, and 30-second idle-in-transaction limit. Existing loopback tools use their private configuration and legacy entry point. Injected pools, including the shared-GPU controller pool, are trusted composition inputs. Construct them with equivalent connection limits and TLS, and use the runtime configuration's client for transaction-pooled application connections.

## Ledger, isolation, and recovery

- Admission locks the account row before checking available credits or key replay, then serializes global capacity and locks the reference and consent. The reservation, job, secrets and dispatch outbox row commit together.
- Settlement reacquires the account, capacity, consent, and job locks and checks the current job state. Capture and release compete for the same job and reservation. The locked account and database checks enforce `0 <= held <= balance`. A unique ledger entry permits one terminal settlement per job.
- Grant and reversal lock the canonical vendor purchase line first, then the account. At READ COMMITTED, statements after the lock see an earlier transaction's commit. Unique event and delivery identities handle replay and reject conflicting reuse. Reversal applications and ledger entries commit with the balance change. A reversal can claw back available credits and record debt for any shortfall, preserving existing holds and freezing new spending. The store fulfillment path uses the same line lock plus its fulfillment row lock and retains acknowledgement before grant.
- The repository runs these operations at READ COMMITTED and retries SQLSTATE `40001` and `40P01` up to two times. No provider, payment, or storage I/O runs inside these retries. When a connection drops around COMMIT, reconcile with durable identifiers and replay the same operation key.
- The outbox commits one row per job and operation. Workers claim using `SKIP LOCKED`; an expired lease makes the row available again and a stale acknowledgement cannot complete a reclaimed lease. Delivery can repeat after a crash. Provider execution IDs, terminal evidence and durable write IDs fence side effects, and cleanup needs its normal idempotent acknowledgement. If the provider outcome is uncertain, use reconciliation before releasing occupancy or attempting new work.

Take encrypted backups with WAL/PITR coverage and rehearse restoring into an isolated database. Verify migration history, account balances, holds, ledger entries, pending reversals, execution evidence, and outbox leases. Preserve credit event identities and external execution/object IDs across recovery. Before resuming workers after a restore, reconcile with payment sources, provider occupancy, and retained objects. Confirm application access, retention, recovery point, and recovery time with the operator.

## Verified identity and account deletion

Section 05 supplies the repository's `resolveAccount` to `verifyBearer` and composes `const handleCloudAi = createVerifiedCloudHandler({ service, enabled: true })`. Call it with the event and the verified `{ accountId, scopes }`. It requires generation scope on job and reference routes and scopes exact-key job lookup to the verified account. The separate token handler remains available for pilot and offline callers.

Account deletion returns a durable request ID with HTTP 202. The request blocks new job admission and production reference staging, fences output access, and makes existing jobs and private uploads eligible for the normal reconciliation and erasure sweeps. Purchase and ledger rows remain available for retention and reconciliation.

## Payment intake and decisions pending sections 04 and 05

The optional `creditIntake` supplies trusted `resolveSku({ source, sku, purchaseEventId, accountId })` and `resolveReversal({ purchaseEventId, reason })` functions. `grantCredits({ purchaseEventId, source, accountId, sku, credits, occurredAt })` uses the canonical purchase ID and epoch-millisecond occurrence time. The SKU resolver supplies the normalized vendor, environment, application ID, product ID, quantity, currency and amount in minor units. The database catalog remains authoritative for new grants. Verified Microsoft Store intake also requires `fulfilled: true` from the resolver.

`reverseGrant({ purchaseEventId, reason })` deduplicates by the canonical purchase ID and reason. Its resolver supplies the verified vendor, environment, application ID, owner, positive credits and occurrence time, including for a reversal received before the grant. An unresolved reversal returns `reversal_unresolved` so intake can retry. A `stripe:<dispute_id>:won` grant must supply the verified `originalPurchaseEventId` through the SKU resolver. The win gets a stable grant ID and reinstates credits only after a matching chargeback has applied. Refunds prevent reinstatement and can claw back credits already reinstated. The injected reversal policy supports `debt` (default, records shortfall and freezes spending) and `clamp` (claws back only available credits).

- **04** Decide the approved SKU, price and credit catalog, verified ingress and fulfillment, partial refund handling, and the production reversal policy.
- **05** Decide the production provider and activation path, controller and erasure identities, database endpoint, connection budget, and backup/restore targets. The reviewed database manifest supports shared lifecycle state independently of the provider adapter.

Run the isolated production database tests with `SLIPUP_CLOUD_TEST_PG_BIN` pointing to the PostgreSQL 17 binary directory and `node --test tests/cloud-ai/production-db.test.cjs`.
