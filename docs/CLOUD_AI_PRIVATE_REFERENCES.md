# Cloud AI consent and private reference lifecycle

The disabled handler accepts an authenticated request for a reference grant only
when a trusted consent record permits the account, canonical WAV SHA-256 and
specific request. The request digest is SHA-256 of UTF-8
`JSON.stringify([text.trim(), refText.trim()])`. Consent authorizes one
reference grant and one job. The idempotency key remains separate so an exact
retry can retrieve the original job. A client checkbox cannot enroll consent.

The offline desktop preview seeds evidence for its fixed synthetic sample and
uses the new server-side lifecycle. The packaged desktop and public website
have no upload or enrollment integration. The in-process AES-GCM store is a
test double.

1. The server chooses the temporary reference and write IDs. The repository
   records the grant, expiry and write intent before any storage call. The WAV
   is parsed and hashed server-side. The grant is single-use and bounded by
   the consent expiry. The staging service verifies the immutable write
   receipt before making the reference eligible for admission.
2. Admission locks the upload row, compares the authorized request digest, and
   claims the reference in the same transaction that reserves credits and
   records dispatch intent. The worker may read only the matching, currently
   dispatched execution. It checks authorization and the byte digest before
   returning audio to the simulated provider.
3. Unclaimed releases, expired grants, revoked consent and uncertain PUTs
   are reconciled by `sweep()`. Claimed references use existing job cleanup
   and stay in storage while provider occupancy is uncertain. Cleanup obtains
   a durable fence for the exact object and write ID, then deletes and performs
   a separate authoritative erasure check with that fence. The repository
   retains cleanup intent until the check confirms zero payload versions and
   zero outstanding uploads. A retry reuses the same fence.
   Saved clips and generated outputs use different paths.

Before expiry or explicit release, an exact upload retry can recover a lost
write response using the same ID and digest. The storage adapter must return the
original immutable write receipt for identical bytes and reject any replacement.
The adapter's fence and erasure proof refer to its authoritative storage
namespace. Backups, replicas, worker caches and physical-media retention need
separate policies and verification.

Migration `003_private_references.sql` is prepared separately from the applied
migration chain. See [the migration review and test plan](CLOUD_AI_MIGRATION_003_REVIEW.md)
for blockers and the separately authorized PostgreSQL test.
It leaves existing migration checksums and data alone. The private PostgreSQL
adapter is opt-in and requires 003; the existing adapter defaults are preserved.
The runtime role cannot write the verified consent or its request scope.
Use a dedicated enrollment authority with audited, least-privilege access.
The production design still needs speaker verification, revocation propagation
and rules for audio, metadata, evidence and tombstone retention.

A real storage adapter must implement conditional immutable puts and a durable
write fence that excludes every late commit for that write ID. Aborting a
request, object absence, and provider cancellation are insufficient evidence.
Verify the selected storage mechanism under crash, partition and delayed PUT
conditions, with private access, managed keys and bounded worker access.
Any lifecycle expiration must respect the provider occupancy and retention
policy. A scheduled reconciler needs retries, alerts and a backlog policy.
Use edge upload limits and abuse controls before exposing endpoints.
Live PostgreSQL behavior, actual key management, authenticated speaker
enrollment and real GPU fencing are outside the offline verification.
