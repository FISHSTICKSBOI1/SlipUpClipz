# Cloud AI shared worker rehearsal

## Local regression environment

Use Node.js 24 and install the pinned server dependencies with `npm ci --prefix netlify/lib/cloud-ai`. Set `SLIPUP_CLOUD_TEST_PG_BIN` to a local PostgreSQL 17 `bin` directory. The database test creates a fresh cluster in the temporary directory, listens on an ephemeral IPv4 loopback port, and stops that cluster during cleanup. It needs no existing database, connection string or pilot credential. Use a non-administrative account for `initdb` on Linux.

Set `CLOUD_AI_TEST_OPENSSL` to the absolute path of a local OpenSSL executable. The mTLS tests generate temporary certificates and use loopback only. The Auth0 verifier uses `jose` from the pinned dependencies. Windows process-containment fixtures also use an installed Python 3.

```powershell
$env:SLIPUP_CLOUD_TEST_PG_BIN = 'C:\Program Files\PostgreSQL\17\bin'
$env:CLOUD_AI_TEST_OPENSSL = 'C:\Program Files\Git\usr\bin\openssl.exe'
$env:CLOUD_AI_PILOT_DEPENDENCIES = (Resolve-Path 'netlify/lib/cloud-ai').Path
npm run test:cloud
node --test --test-concurrency=1 'tests/cloud-ai/*.test.cjs'
```

Review the reported skipped tests before treating a run as a full regression. PostgreSQL and mTLS coverage requires the settings above.

The shared worker is opt-in and accepts only an in-process simulator. The existing Cloud AI job repository remains responsible for consent, dispatch fencing, credit reservations, durable output validation and settlement. The new singleton state coordinates the availability of one shared worker. Existing desktop and website entry points have no production Cloud AI provider wired to them.

## Local operation

Use the existing localhost-only desktop preview to exercise capacity requests, startup progress, job cancellation and the fixed synthetic WAV. The start control makes an authenticated request without passing a reference or reserving credits. The dialog can be dismissed or switched to Local AI while startup progresses. Submit the generation after readiness so the existing short reference and job expiry limits also work when a hosted allocation takes several minutes.

The optional disposable PostgreSQL test uses `SLIPUP_CLOUD_TEST_PG_BIN` to select the installed PostgreSQL tools. It creates a fresh loopback cluster, checks its data directory, then applies migrations 001–005 as a synthetic schema owner. Migration 005 is proposed for isolated use and is outside the existing migration runner. That runner will not automatically apply it to any existing database.

## Worker lifecycle

- Explicit startup checks authentication, Cloud AI eligibility, and available generation credits. It reserves a worker lease and its worst-case infrastructure cost before calling Start. The lock is shared with job admission. Concurrent requests see the same lease. Start replies do not establish readiness.
- A reconciler obtains lease-bound, sequenced provider observations. Only observed phases and a bounded download percentage reach the customer API. Stale readings cannot authorize a new dispatch.
- The default inactivity period is 20 minutes. Configuration accepts 15–30 minutes. The idle countdown runs only while the queue and the occupied execution slots are empty. Ready-state job admission checks the worker lease and requires enough time before the shutdown deadline to honor the existing job expiry.
- The budget uses whole microdollars and UTC calendar days. A lease reserves from the daily budget before Start, including portions on both days if it crosses midnight. The simulation uses elapsed wall time until verified shutdown as a conservative upper estimate. It does not treat this estimate as provider billing. The planned budget requires a separate launch guard, watchdog and provider reconciliation for hosted use. External shutdown or billing delays can exceed a controller estimate.
- An operator-only emergency method disables further admission and asks the reconciler to stop the lease. Interruption, stale telemetry or an absolute deadline also closes admission. A Stop reply does not release the lease. A fresh stopped observation must fence the old lease so that a late Start cannot appear after release. Hosted implementations must prove this property independently. An ambiguous Start is never retried automatically.

## Dispatch and credits

One scheduler turn gathers up to four already available jobs, at most one per account in oldest-first order. A lone request moves immediately. Size eight is experimental and additionally requires reviewing the existing job-capacity policy and database capacity limit. Size sixteen is rejected. Cleanup and reconciliation continue using the existing outbox.

Before dispatch, each job acquires its existing execution fence. The simulated adapter processes separately authorized references and binds each output to its job, execution, reference digest and output digest. Delivery follows the identity in the result rather than its list position. Malformed or duplicate identities fail the batch; an item-level failure releases only that job's reservation. Captures still require the existing durable write receipt and consent check. Infrastructure activity has no customer ledger entry.

## Before the first hosted desktop synthetic test

1. Prepare an isolated synthetic-only Electron entry using the reviewed main process and HTTPS IPC. Bind it to the authenticated test backend. The localhost browser preview and isolated PostgreSQL test currently exercise these paths separately.
2. Implement and rehearse the hosted provider adapter using the existing transactional execution and worker-generation protections. Extend the one-execution controller to represent one GPU batch with multiple separately fenced jobs. Validate the lifecycle epoch, enforce per-item cancellation and map results through trusted worker receipts. Keep management credentials server-side, assign an independent watchdog, and rehearse absent-instance proof and a late or lost Start.
3. Review hosted migration and role grants, independent controller scheduling, UTC budget admission, and provider metering reconciliation. Keep synthetic traffic on a dedicated test database, group and registry target. Establish an operator reset procedure for the emergency latch before exposing controls.
4. Verify a private listening path. The account owner can provide one temporary R2 Object Read & Write credential scoped only to `slipupclipz-reward-runtime-test` in the existing masked launcher. The small live fixture must pass signed upload and download, anonymous denial, integrity, expiry and exact-object deletion. Give a separate restricted exporter only short-lived object-specific upload URLs and keep the inference worker's network guard intact. Retrieve a few synthetic WAVs and compare anonymized local and cloud clips for speaker similarity, naturalness and artifacts. The isolated timing benchmarks do not satisfy this gate.

Start the hosted rehearsal only with separate authorization. The pinned model, both 1.05 temperatures and existing sampling settings are required for the listening and generation check.
