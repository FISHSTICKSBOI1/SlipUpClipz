-- Requires an independently provisioned, dedicated cloud_ai_gpu_controller role.
-- Apply together with 005 inside the approved shared-GPU migration transaction.
REVOKE UPDATE (state) ON cloud_ai.shared_gpu FROM cloud_ai_app;
GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_gpu_controller;
GRANT SELECT (singleton, state), UPDATE (state) ON cloud_ai.shared_gpu TO cloud_ai_gpu_controller;
GRANT SELECT (status) ON cloud_ai.jobs TO cloud_ai_gpu_controller;
GRANT SELECT (state, dispatch_started_at) ON cloud_ai.job_executions TO cloud_ai_gpu_controller;
GRANT EXECUTE ON FUNCTION cloud_ai.lock_capacity() TO cloud_ai_gpu_controller;
