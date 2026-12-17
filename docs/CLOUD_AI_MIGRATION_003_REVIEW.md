# Migration 003 review and isolated PostgreSQL plan

**Decision: hold Migration 003 as written.** This review used source and mocked
tests. The migration SQL is unchanged and no PostgreSQL connection was made.

## Compatibility and integrity

| Area | Source review |
| --- | --- |
| 001 schema | The two new tables are additive. The scope references a consent ID and the upload references the exact consent, account, WAV digest and request digest via composite foreign keys. Unique consent and write IDs prevent reuse. The existing media row and job foreign keys remain in place. Verify forward application with populated 001 fixtures, including legacy consent/media rows. |
| 002 controller | 003 references no controller tables or roles and changes no occupancy, credit, or outbox schema. Check controller ACLs, indexes, history and data before and after. |
| Roles | The new tables revoke PUBLIC and runtime blanket access. Runtime can read scopes, insert selected upload columns, update upload state and cleanup time, and execute one schema-owner finalizer. Scope enrollment stays outside runtime. Verify effective privileges and inherited/default grants. Keep the finalizer owned by the migration role, use a fixed search path with `pg_temp` last and fully qualified relations, and revoke PUBLIC execution in the same transaction as creation. |
| Transactions and rollback | The SQL consists of transactional DDL with no backfill. Apply it and its checksum history row in the same transaction under the existing advisory lock. A failed or interrupted transaction must leave both schema and history unchanged. The current runner intentionally excludes 003. The SQL file alone has no replay or environment guard. |
| Retention | Terminal upload rows deliberately retain a tombstone. Define how long to retain tombstones, scopes, and evidence and how to purge them in foreign-key order only after storage, delayed writes, and audit requirements are accounted for. The cleanup index covers candidate states, but the expiry/revocation join and ordering need an execution-plan check under a realistic backlog. |

### Confirmed defects and follow-up

1. **Owner and write-token checks accept NULL.** The schema-owner
   `finish_reference_upload` uses `<>` on nullable function arguments. With a
   valid writing row, a NULL owner or write token makes the comparison UNKNOWN,
   and PL/pgSQL does not enter the rejection branch. The preceding account lock
   also does not require a match. This is reachable by a role with function
   execution and direct SQL access, independently of the HTTP input validation.
   Require non-NULL arguments, verify the account row, and compare identities
   NULL-safely. Test missing, NULL, incorrect, and correct inputs individually.
2. **The privileged expiry check trusts its caller's clock.** A caller can
   pass an old `checked_at` to finalize an expired upload or consent that
   remains in verified status. Passing NULL for time instead makes the consent
   lookup fail. Use PostgreSQL's clock after obtaining the relevant locks, and
   cover a transaction that waits until after expiry. Test excessive and
   infinite upload deadlines. Enforce issued expiry within the corresponding
   consent and the server's short grant window at the database boundary.
3. **The runtime can acknowledge erasure through direct state updates.** A
   direct `retired → deleted` update passes the trigger, and the current
   database does not verify storage. The intended trust boundary is the
   authenticated storage adapter and restricted service, not an untrusted
   database client. Before production, decide whether a narrower cleanup role
   and an explicit acknowledgement operation are required. Keep untrusted
   callers away from runtime credentials. Audit effective grants.
4. **Avoid mixed legacy and private admission.** The private service binds a
   scoped grant to the exact request. The legacy repository path admits
   pre-existing legacy references using account and audio digest consent. If
   both paths are enabled against the same customer dataset, a legacy reference
   with the same digest can use a scoped consent without its request check.
   Test cutover with legacy rows, keep legacy admission offline and enforce
   the scoped requirement in the trusted production admission path.

## Isolated PostgreSQL test plan

1. After approval, use an **ephemeral, loopback-only PostgreSQL cluster** and
   temporary data directory with the same major PostgreSQL version as the
   existing local setup. The current repository guard expects the name
   `slipupclipz_cloud_ai` and `cloud_ai_app`; use those names only inside the
   isolated cluster on a distinct port. Require a fresh cluster marker and
   verify the port, database and role on every connection before issuing DDL
   or writes. Use scratch authentication, never the existing private env files.
   If local binaries are unavailable, stop and report the prerequisite.
2. Test the current 003 SQL against synthetic data for the NULL and stale-clock
   cases and record expected failures. Review a corrected 003 before acceptance
   testing. Set up scratch migrator, runtime and unprivileged roles. Load 001
   then 002, confirm both checksums, and seed only synthetic accounts, credits,
   consents and controller records. Snapshot schema, ACLs and row counts.
3. Inject an error after running 003 DDL and before committing the history
   entry. Confirm no new objects or history survive. Repeat with client
   disconnect. Then apply corrected 003 and its checksum atomically. Check
   exactly one new history row, refuse a different checksum and verify a
   matching replay performs no DDL. Confirm 001/002 objects and fixture data
   are intact. Use an approval-gated scratch harness, leaving existing runners
   unchanged.
4. Run privilege and integrity tests under the real roles. Include PUBLIC
   execution, unauthorized consent writes and enrollment, attempts to change
   immutable identities, mismatched accounts and digests, duplicate grants,
   wrong owner or write token, expired/revoked consent, invalid transitions,
   invalid PCM metadata, role memberships and search-path shadowing. Verify
   legacy synthetic data remains readable and private admission denies it.
5. Use independent connections and restarted application processes. Race
   grant, upload finalization, revocation, claim, release, and cleanup.
   Exercise delayed PUT, lost responses, retry after database acknowledgement
   loss, expiry, concurrent sweepers, same-key replay and provider cancellation.
   Verify terminal cleanup requires erasure evidence and never changes a
   settled charge. Verify occupied jobs retain their reference. Check backlog
   plans, lock timeouts and that competing uploads do not strand credit holds.
6. Report only synthetic counts and error codes, shut down only the scratch
   cluster, and remove its verified temporary directory. The existing database
   requires a separate approval for any later application.

**Approval needed:** “I approve creating, writing to, stopping, and removing an
ephemeral loopback-only PostgreSQL cluster for synthetic 001/002/003 integration
tests, including transaction rollback and intentional failure injection. The
existing local and production databases are out of scope.”

## Trusted speaker enrollment

Start an invite-only pilot with self-voice enrollment and human review. Require
an authenticated, recently reverified speaker to record a short, server-issued,
single-use random phrase before expiry in a separate enrollment flow. Have a
reviewer check challenge speech, liveness indicators, speaker match to the exact
reference, and explicit authorization for the target text and transcript.
Reviewers should decline ambiguous, multi-speaker, suspected replay/synthetic,
or third-party samples. Voice similarity and liveness scores are fallible
signals. A login, checkbox, or voice match alone cannot establish permission.
Use manual review for suspicious and disputed cases and measure false accepts
on replay, impersonation and synthetic samples before considering automation.

The enrollment authority writes an audited evidence ID and a short-lived
per-request scope after authorization, linking the speaker, requesting account,
exact canonical reference hash, exact request digest, terms version, and expiry.
Keep evidence isolated with narrow access and a defined retention policy. Give
the speaker a revocation path, stop new admission and worker reads on
revocation, and reconcile work already dispatched. Design third-party sharing
later as a speaker-initiated grant to a verified recipient, with separate
review and revocation. The self-voice and owner-controlled sharing pattern has
a precedent in [ElevenLabs' enrollment documentation](https://elevenlabs.io/docs/help-center/product/voices/voice-cloning/can-i-create-a-professional-voice-clone-of-someone-elses-voice).

## Dependency and storage boundaries

The server package directly declares `pg` only. Its locked transitives support
the PostgreSQL driver. The optional `pg-cloudflare` branch is unused for the
current Node runtime and can be omitted at install time after validating that
build profile. The public npm advisory audit of the server lock returned zero
reported vulnerabilities. A filename-only scan for common credential patterns
matched the earlier loopback TLS fixture key and an intentionally fake database
password in a redaction test. The 004c6475 change added no credential files.

Permanent erasure here means no recoverable payload or unfinished upload in the
adapter's authoritative scope and an active permanent write fence. For
versioned stores, a successful ordinary delete or missing current object can
leave recoverable versions. Check all versions for the exact key, incomplete
uploads, and any controlled replicas or backups. An implementation using a
storage broker must fence at the actual write commit boundary. A database flag
by itself cannot prevent a delayed provider PUT. Test these guarantees against
the selected provider before enabling endpoints.
[PostgreSQL security-definer guidance](https://www.postgresql.org/docs/current/sql-createfunction.html)
· [S3 version deletion semantics](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)
