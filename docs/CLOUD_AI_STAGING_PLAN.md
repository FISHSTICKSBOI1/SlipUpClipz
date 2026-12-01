# Cloud AI staging plan

## Deployment and cost

Use one Deploy Preview or branch-deploy context on the existing Netlify project. Reuse the build and Functions configuration in `netlify.toml`. Verify that `website/public/_redirects` rewrites `/cloud-ai/*` to the Cloud AI function before the catch-all and returns API responses without a client redirect. Use existing, already-authorized resources only, with zero incremental spend. Netlify build, Functions and scheduled invocation allowance, runtime context scoping, and deployed routing and scheduler behavior each need verification (needs owner check). If testing would require a new site, paid capacity, or additional authorization, keep staging disabled.

## Isolation and configuration

Scope all staging values to Functions in the selected context only. Verify the actual runtime `CONTEXT` and require both `CLOUD_AI_ALLOW_NONPROD=true` and `CLOUD_AI_ENABLED=true` (exact lowercase strings). Start disabled and check that either flag being absent blocks Cloud AI there. Use the existing Auth0 dev tenant with a dedicated staging API identifier and authorized native test app. Set `AUTH0_ISSUER` and `AUTH0_AUDIENCE` to the dev values. Tenant, API and native app availability, login configuration and quota (needs owner check). Use separate non-production credentials and media key throughout. Keep production credentials and direct migration credentials out of staging Functions.

Use a dedicated staging branch or database on the existing Neon project only if it fits the free allowance. Branch or database availability, compute, storage, and any backup usage (needs owner check: may incur cost). Use an empty database with the name required by the runtime and separate staging app and migrator roles. Plan and verify migrations against that target using the direct connection outside Netlify. Set `CLOUD_AI_DATABASE_URL` to the staging pooled runtime connection with verified TLS and use a staging-only `CLOUD_AI_MEDIA_KEY`. Verify the database target before any test writes.

The site-wide Netlify Blobs store is shared across deploys. The website survey operations guide prohibits testing writes in previews. Cloud AI staging must use only its isolated Postgres for data and media. Keep all staging test traffic away from Blobs-backed writes.

## Test scope

- Verify health, dev sign-in, wrong-audience rejection, scope enforcement and authenticated balance. Exercise consent acceptance and revocation and verify that revoked consent blocks a new reference grant.
- Use synthetic voices only. Upload a small synthetic WAV against a matching reference grant, test rejected uploads after grant expiry, and check release and cleanup of unused references. Keep customer audio, tokens and test identifiers out of logs and reports.
- Read available and reserved balances in staging. Verify seeded balances separately with 04's `grantDevCredits` helper and the contract section 4 dev adapter on disposable loopback Postgres. The helper requires development or test mode and `CLOUD_AI_ENABLED=false`. Use the dev runtime for the balance assertion and keep dev grants out of the hosted ledger.
- Verify account-data deletion is repeatable and reaches completion. Check that media and prompt data are erased and required ledger, purchase and consent records are retained. Verify maintenance through sanitized counts and confirm ordinary HTTP requests cannot invoke it. If staging schedule delivery is unavailable, exercise the maintenance runner against the disposable local database and record the hosted coverage gap.
- With valid inputs, expect generation admission to return HTTP 503 `capacity_unavailable`. The entrypoint supplies no GPU provider, so this plan incurs no inference cost. Successful generation and output playback are outside staging coverage.

## Go/no-go and teardown

- **Go** only after the owner verifies existing authorization, zero incremental spend, credential and database isolation, and selected-context routing and gating. Require the expected smoke results before calling staging verified.
- **No-go** if a prerequisite is unresolved, staging can reach production data or Blobs, or generation can reach a provider. Keep or return the feature to disabled.

After testing, disable Cloud AI and verify 503, remove staging variables and access, revoke disposable sessions and credentials, and remove the isolated staging data and local fixtures. Record only sanitized results and any remaining cleanup.
