-- Local pilot roles are provisioned by the isolated bootstrap before migration.
GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_enroller, cloud_ai_broker;
GRANT SELECT, INSERT ON cloud_ai.controller_requests TO cloud_ai_gpu_controller;
GRANT SELECT, INSERT, UPDATE ON cloud_ai.controller_executions TO cloud_ai_gpu_controller;
GRANT SELECT (generation_id,worker_id,pod_id,invalidated_at) ON cloud_ai.worker_generations TO cloud_ai_gpu_controller;
GRANT SELECT (generation_id,pin,secret_ref,expires_at,revoked_at) ON cloud_ai.worker_certificates TO cloud_ai_gpu_controller;
GRANT SELECT, INSERT, UPDATE (invalidated_at) ON cloud_ai.worker_generations TO cloud_ai_enroller;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON cloud_ai.worker_certificates TO cloud_ai_enroller;
GRANT SELECT (reference_id,account_id,write_id,sha256,expires_at,state,consent_id) ON cloud_ai.reference_uploads TO cloud_ai_broker;
GRANT SELECT (consent_id,account_id,reference_sha256,status,scope,evidence_id,expires_at) ON cloud_ai.consents TO cloud_ai_broker;
GRANT SELECT (job_id,account_id,reference_id,reference_sha256,consent_id,status,provider_state,run_until,
  output_expires_at,output_pending,reference_pending) ON cloud_ai.jobs TO cloud_ai_broker;
GRANT SELECT (job_id,write_id,state,object_key) ON cloud_ai.job_writes TO cloud_ai_broker;
GRANT SELECT (job_id,state,completion_evidence,lease_until) ON cloud_ai.job_executions TO cloud_ai_broker;
GRANT EXECUTE ON FUNCTION cloud_ai.confirm_reference_erasure(text,uuid) TO cloud_ai_broker;
