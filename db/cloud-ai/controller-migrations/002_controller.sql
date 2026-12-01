-- Version 002; explicit approval-gated local migration, never automatic bootstrap.
-- A dedicated least-privilege controller role/grants require separate review.
CREATE TABLE cloud_ai.controller_executions (
 execution_id uuid PRIMARY KEY, job_id uuid NOT NULL UNIQUE,
 state text NOT NULL CHECK(state IN ('accepted','authorized','running','succeeded','failed','cancelled','absent_fenced')),
 epoch uuid NOT NULL, worker_id uuid, authorization_until bigint NOT NULL,
 cancel_requested boolean NOT NULL, receipt_id uuid UNIQUE, result_hash text,
 fingerprint text, cleanup_pending boolean NOT NULL,
 CHECK(execution_id<>job_id),
 CHECK((state IN ('succeeded','failed','cancelled','absent_fenced'))=(receipt_id IS NOT NULL)),
 CHECK((state='succeeded')=(result_hash IS NOT NULL)),
 CHECK(result_hash IS NULL OR result_hash ~ '^[a-f0-9]{64}$'),
 CHECK(fingerprint IS NULL OR fingerprint ~ '^[a-f0-9]{64}$'),
 CHECK(state NOT IN ('authorized','running') OR worker_id IS NOT NULL)
);
CREATE TABLE cloud_ai.controller_requests (
 request_id uuid PRIMARY KEY, expires_at bigint NOT NULL
);
REVOKE ALL ON cloud_ai.controller_executions, cloud_ai.controller_requests FROM PUBLIC, cloud_ai_app;
CREATE INDEX controller_occupied_idx ON cloud_ai.controller_executions(state)
 WHERE state IN ('authorized','running');
CREATE INDEX controller_cleanup_idx ON cloud_ai.controller_executions(execution_id)
 WHERE cleanup_pending;
CREATE INDEX controller_requests_expiry_idx ON cloud_ai.controller_requests(expires_at);
