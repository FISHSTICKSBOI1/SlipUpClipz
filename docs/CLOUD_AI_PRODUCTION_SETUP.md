# Cloud AI production setup

## 1. Overview and order of operations

Keep Cloud AI disabled until the owner approves the production smoke test. Obtain owner approval before **each live step**, including changes to test tenants, provisioning, migrations, deployments, activation, rollback, publication, and release.

1. **Owner and 05** review the Auth0 settings and confirm the private production inputs represented here by placeholders. With owner approval for each tenant change, the owner applies the reviewed Auth0 configuration to development first and then to production after verification.
2. **Owner, 05, and 01** provision and verify the database. With owner approval for each live action, the owner provisions the database and backup, 05 coordinates the setup, and 01 reviews and runs the production migration procedure.
3. **05 and owner** configure Netlify Production and deploy with Cloud AI disabled. Obtain owner approval for the configuration and deployment.
4. **05, 06, and 03** coordinate consent and desktop configuration. 05 supplies the approved wording and values, 06 owns packaging and the hash, and 03 validates the desktop integration and loopback login. Obtain owner approval before legal publication or release.
5. **Owner, 05, and 01** run the production verification with read-only probes or test accounts. Obtain owner approval separately for live probes, enabling, disabling, and any recovery action. Keep access disabled after the smoke test until the owner approves activation.

## 2. Auth0 production

**UNVERIFIED in code — tenant configuration and rollout.** The following settings come from the supplied Auth0 plan. The repository verifies tokens and implements desktop PKCE, and the owner must verify the deployed tenant settings independently.

- Configure the dedicated Cloud AI API with identifier `<api-identifier>`, RS256, `token_lifetime` and `token_lifetime_for_web` both 900 seconds, scope `cloud-ai:generate`, RBAC off, and offline access on. Authorize only the dedicated native app for this API.
- Give the native app only the `authorization_code` and `refresh_token` grants. Use PKCE with S256, no web origins, and cross-origin authentication off. Enable refresh token rotation and reuse detection with reuse interval zero. The proposed limits are 30 days absolute and 14 days inactivity.
- The plan specifies callback `http://127.0.0.1/callback` and logout `http://127.0.0.1/logout`. This checkout binds numeric loopback on an ephemeral port and sends `http://127.0.0.1:<ephemeral-port>/cloud-ai/callback`. **UNVERIFIED — final callback registration, Auth0 acceptance of the port behavior, and the planned logout URI.** 03 must confirm the registration against the desktop flow before rollout. Desktop sign-out uses refresh token revocation.
- The owner reviews a `tenant.yaml` and applies it through Auth0 Deploy CLI with `AUTH0_ALLOW_DELETE=false`, starting with the development tenant. Verify PKCE login, the token's issuer, audience, RS256 signature, timestamps and scope with local `verifyBearer`, then confirm refresh rotation and reuse revocation with a disposable test session. Netlify receives `AUTH0_ISSUER` and `AUTH0_AUDIENCE` as its only Auth0 inputs. Keep client and Management API secrets out of Netlify.

During JWKS fetch failures, the verifier can use a previously cached matching key for up to about 70 minutes after the last successful fetch (10 minutes fresh plus up to 60 minutes stale). Without a usable cached key during an outage, authenticated requests fail with 503. For a signing-key compromise, obtain emergency owner approval and set `CLOUD_AI_ENABLED=false`. Revoke affected refresh tokens and coordinate signing-key rotation with the owner. The local verifier has no per-token revocation check. An issued access token cannot be individually revoked through this service before expiry, and verification includes up to 30 seconds of clock skew. **UNVERIFIED — live Auth0 revocation and rotation behavior.** Confirm recovery before re-enabling.

## 3. Neon production database

Use a dedicated PostgreSQL database on a server compatible with the migrator's PostgreSQL 17 minimum and the fixed database name checked by `production-bootstrap.sql` and `database-config.cjs`. After owner approval, a separate database administrator runs `db/cloud-ai/production-bootstrap.sql` once and provisions credentials separately. `cloud_ai_migrator` owns the Cloud AI schema and migration objects. `cloud_ai_app` has schema usage and explicit table, column, and routine grants for runtime operations. `cloud_ai_gpu_controller` is a separate login with narrowly granted controller privileges. The production preflight checks ownership, role memberships, privileged role attributes, and CREATE and TEMP permissions.

Use the transaction-pooled endpoint as the app role for runtime and the direct endpoint as the migrator for migrations only. Both use TLS verify-full. Keep the direct migration URL out of Netlify in every context. **UNVERIFIED — actual Neon endpoints, grants and backup or branch capabilities.** Confirm these on the approved target before use.

Before migrating, take a recoverable backup or create a verified pre-migration recovery branch. When upgrading from 016, pause event writers and transport workers before applying 017. On the reviewed release, use `node netlify/lib/cloud-ai/pg/migrate.cjs --plan` with the direct credentials, compare the applied checksum history and pending entries with the manifest below, then run the same command with `--apply` after approval. Re-run `--plan` and require an empty pending list. The runner serializes updates and commits pending SQL and history together. Stop on history or checksum mismatch.

The production manifest in `netlify/lib/cloud-ai/pg/migrate.cjs` applies these files in order:

1. `db/cloud-ai/migrations/001_cloud_ai.sql`
2. `db/cloud-ai/reference-migrations/003_private_references.sql`
3. `db/cloud-ai/shared-gpu-migrations/005_shared_gpu.sql`
4. `db/cloud-ai/shared-gpu-migrations/006_shared_gpu_controller_grants.sql`
5. `db/cloud-ai/production-migrations/013_contract_v12.sql`
6. `netlify/lib/cloud-ai/pg/migrations/014_private_media.sql`
7. `db/cloud-ai/production-migrations/015_consent_contract.sql`
8. `db/cloud-ai/production-migrations/016_api_hardening.sql`
9. `db/cloud-ai/production-migrations/017_outbox_pull.sql`
10. `db/cloud-ai/production-migrations/018_outbox_receipts.sql`

The runner has no down migrations for any of these files. Treat applied changes as forward-only and append a reviewed fix where possible. In particular, 016 permits maintenance to scrub application data and 017 backfills timestamps and subscription state before revoking legacy delivery access. Reversing DDL cannot recover erased data or reconcile new delivery state. If the owner approves a restore, disable traffic, quiesce writers, restore the pre-migration branch or backup, and verify it before switching the runtime endpoint. Reconcile post-restore-point payments, ledger events, execution state and pending outbox work before resuming.

Use read-only catalog queries to verify target identity, role ownership and grants, migration history and expected tables and routines. Confirm verified TLS for both connections. On a restored branch, check aggregate ledger balance and holds, outbox acknowledgements, receipts and pending work for consistency. Report aggregates and pass/fail results.

## 4. Netlify environment — Production only

Configure runtime variables in the Production context with Functions scope where applicable. Deploy Previews get none of the Cloud AI variables. Format descriptions and code defaults below are reference material for the owner.

| Variable | Purpose and format |
| --- | --- |
| `CLOUD_AI_ENABLED` | Exact lowercase boolean string. Only the true string enables the public entrypoint. |
| `AUTH0_ISSUER` | Exact HTTPS issuer URL with trailing slash, in the form `https://<tenant-domain>/`. |
| `AUTH0_AUDIENCE` | Nonblank exact API identifier `<api-identifier>`, matching the token audience. |
| `CLOUD_AI_DATABASE_URL` | Secret transaction-pooled PostgreSQL URL using the app login and fixed database name from the loader. Use a PostgreSQL scheme and percent-encoded credentials as required. Query strings, fragments and raw whitespace are rejected. |
| `CLOUD_AI_MEDIA_KEY` | Secret 32-byte key encoded as canonical standard Base64, exactly 44 characters including the final padding equals sign. The runtime uses it for private media and derives a telemetry key from it. |
| `CLOUD_AI_ALLOWED_ORIGINS` | Optional comma-separated exact serialized HTTPS origins with no trailing slash, path, query or fragment. Omit for main-process requests. |
| `CLOUD_AI_ALLOW_NONPROD` | Nonproduction bypass, active only when this and the enable flag are both the exact lowercase true string. Leave unset for this rollout. |
| `CLOUD_AI_DB_TLS` | TLS mode. Omit to use the verify-full default or explicitly select verify-full. The loopback-only mode is for disposable local tests. |
| `CLOUD_AI_DB_CA_FILE` | Optional absolute runtime path to a trusted PEM CA bundle in verify-full mode. When omitted, Node uses its trust roots. |
| `CLOUD_AI_DB_POOL_MAX` | Connections per process, default 8, range 1–32. |
| `CLOUD_AI_DB_POOL_IDLE_MS` | Idle pool timeout in milliseconds, default 10000, range 1000–60000. |
| `CLOUD_AI_DB_POOL_LIFETIME_SECONDS` | Connection lifetime in seconds, default 300, range 30–3600. |
| `CLOUD_AI_DB_CONNECT_MS` | Connection timeout in milliseconds, default 5000, range 100–30000. |
| `CLOUD_AI_DB_STATEMENT_MS` | Transaction statement timeout in milliseconds, default 10000, range 100–60000. |
| `CLOUD_AI_DB_LOCK_MS` | Transaction lock timeout in milliseconds, default 3000, range 50–30000 and at most the statement timeout. |
| `CLOUD_AI_DB_IDLE_TRANSACTION_MS` | Idle transaction timeout in milliseconds, default 10000, range 100–60000. |
| `CLOUD_AI_JOBS_PER_MINUTE` | Per-account job admission limit, default 10, maximum 10000. |
| `CLOUD_AI_ACTIVE_JOBS_PER_ACCOUNT` | Per-account active job limit, default 3, maximum 1000. |
| `CLOUD_AI_REFERENCE_GRANTS_PER_MINUTE` | Per-account reference grant limit, default 20, maximum 10000. |
| `CLOUD_AI_JOB_METADATA_RETENTION_DAYS` | Job metadata retention in days, default 90, maximum 3650. |
| `CLOUD_AI_MAINTENANCE_BATCH_SIZE` | Candidate limit per maintenance phase, default 20, maximum 100. |

Optional numeric overrides are positive base-10 integer strings without a leading zero. Never set `CLOUD_AI_MIGRATION_DATABASE_URL` in Netlify. The migration runner reads it separately outside the deployment.

**UNVERIFIED — Netlify's runtime `CONTEXT` and environment scoping.** Confirm that deployed Functions see `CONTEXT` as exactly `production` in Production and that previews receive no Cloud AI config. With the bypass unset, the public API stays at 503 if `CONTEXT` is missing or differs. Check the running Functions, including the scheduler, because build-time visibility alone cannot establish the runtime result.

## 5. Routing, maintenance and kill switch

The checked-in `website/public/_redirects` places this internal rewrite after the download redirect and before the catch-all 404:

```text
/cloud-ai/*  /.netlify/functions/cloud-ai  200
```

Verify the published rewrite preserves Cloud AI request paths without an HTTP redirect. `netlify.toml` points to `dist-website` and `netlify/functions`.

`netlify/functions/cloud-ai-maintenance.cjs` declares the five-minute schedule `*/5 * * * *` and is intended for scheduler-only invocation. The entrypoint checks scheduler headers and returns 404 to ordinary requests. **UNVERIFIED — deployed routing, schedule delivery and platform enforcement of scheduler-only access.** The header check alone does not establish scheduler identity. Confirm platform isolation before enabling.

`CLOUD_AI_ENABLED=false` shuts off public Cloud AI requests with 503 and causes an otherwise allowed scheduler invocation to return 200 with a disabled skip.

## 6. Post-deploy verification

Obtain owner approval for each live step. Use read-only checks and dedicated test accounts. A successful authenticated request can create the test account mapping. Keep tokens, account data and consent IDs out of shared logs.

1. With Cloud AI disabled, request `GET /cloud-ai/health` and expect 503 with `status: unavailable`.
2. Enable in Production and repeat. Expect 200 with `status: ok`. Health runs before authentication and the database is initialized lazily, so continue with the balance check to exercise it.
3. Request `GET /cloud-ai/balance` without credentials and without an Origin header. Expect 401 `unauthenticated`.
4. Retry with a current, correctly signed token from the configured issuer for a different audience. Expect 401 `unauthenticated`.
5. Send a single unlisted HTTPS Origin header to the enabled API and expect 403 `cloud_access_denied`. With the allow-list unset any Origin is rejected. OPTIONS is rejected and responses omit CORS headers even for allow-listed requests.
6. Use a valid test access token without Origin. Expect 200 from `GET /cloud-ai/balance` with integer `available` and `reserved` fields.
7. Review and accept the published consent text in the desktop test session. Post `consentVersion` and `speakerAttestation: true` to `POST /cloud-ai/consents`. Expect 200 with `consentId` and `expiresAt`. Revoke it with `DELETE /cloud-ai/consents/<consent-id>` and expect 200 with `revoked: true`. A well-formed reference grant using the revoked consent and a token with the generation scope should return 403 `consent_revoked`. Use test metadata only and submit no real audio.
8. Observe a scheduled retention run. Its completion log contains only allow-listed numeric counts for settlements, erasures, scrubs, completed deletions and pruned submissions, alongside the fixed event label.
9. Disable again and repeat the public API checks. They should all return 503, including requests with an Origin header or missing credentials. Scheduled maintenance follows its disabled skip behavior.

**UNVERIFIED — live smoke-test results.** Record observed status codes and sanitized maintenance counts during the approved rollout.

## 7. Desktop production configuration

06 owns `build/cloud-ai/production.json` schema v1 and 03 owns validation in Electron. The checked-in file is disabled with blank settings. Preserve the numeric `schemaVersion` and boolean `enabled` types. Fill in the following strings privately for an owner-approved build:

| Field | Placeholder and format |
| --- | --- |
| `auth0Domain` | `<tenant-domain>` as a bare domain without protocol or path. |
| `clientId` | `<native-client-id>` for the native application. |
| `audience` | `<api-identifier>` matching `AUTH0_AUDIENCE`. |
| `apiBaseUrl` | `<api-https-origin>` as the HTTPS origin with no API path. |
| `consentVersion` | `<consent-version>`, up to 100 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. |
| `consentText` | `<published-consent-text>` matching the published Privacy/Terms Cloud AI section. |
| `consentSha256` | `<consent-text-sha256>` as 64 lowercase hexadecimal characters. |

06 computes SHA-256 over the exact UTF-8 bytes of the consent text with no BOM and LF line endings. Hash the decoded text value with its exact whitespace, independently of JSON escaping. 03 verifies that the packaged loader accepts the configuration and rejects a mismatched hash. The desktop client must call the API from the main process without Origin, or its exact HTTPS Origin must be allow-listed. Since the API omits CORS headers, keep browser renderer requests behind the main-process bridge.

**UNVERIFIED — approved production values, the final published consent wording and the resulting hash.** 05 reconciles the text with Privacy/Terms, then 06 hashes it and 03 verifies the packaged result.

## 8. Open owner decisions

- Approve the private Auth0 settings and rollout, including final callback and logout registration after 03 checks the installed flow and the proposed refresh token lifetimes.
- Approve the Neon target, pool budget, backup and restore branch, recovery method and operators.
- Approve the production origin policy, retention and operating limits, final Privacy/Terms text and consent version, and the desktop packaging and release.
- Approve the activation window, emergency switch operator and re-enable criteria. Confirm provider activation before generation rollout. The current Netlify entrypoint supplies no provider and the runtime defaults to unavailable generation capacity.
- **UNVERIFIED — owner policy decisions.** Confirm package pricing and credit amounts, partial refunds and the policy for reversals when credits have already been spent.
