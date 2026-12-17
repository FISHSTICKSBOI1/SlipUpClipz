-- Optional isolated pilot migration. Scope is immutable through the controller API.
-- Existing executions retain their strict receipt scope.
ALTER TABLE cloud_ai.controller_executions
    ADD COLUMN pilot_receipt_kind text NOT NULL DEFAULT 'supervised-pilot'
        CHECK (pilot_receipt_kind IN ('supervised-pilot','synthetic-pilot'));
REVOKE UPDATE ON cloud_ai.controller_executions FROM cloud_ai_gpu_controller;
GRANT UPDATE (state, epoch, worker_id, authorization_until, cancel_requested, receipt_id,
    result_hash, fingerprint, cleanup_pending, host_generation)
    ON cloud_ai.controller_executions TO cloud_ai_gpu_controller;
