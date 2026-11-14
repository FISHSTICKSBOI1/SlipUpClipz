-- Optional, forward-only. Apply after 002. No application-role access.
CREATE TABLE cloud_ai.worker_generations (
 generation_id uuid PRIMARY KEY,
 worker_id uuid NOT NULL UNIQUE,
 pod_id text NOT NULL CHECK (pod_id ~ '^[A-Za-z0-9_-]{1,80}$'),
 boot_id uuid NOT NULL,
 enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 invalidated_at timestamptz,
 UNIQUE (pod_id, boot_id),
 UNIQUE (generation_id, worker_id)
);
CREATE TABLE cloud_ai.worker_certificates (
 pin text PRIMARY KEY CHECK (pin ~ '^[a-f0-9]{64}$'),
 generation_id uuid NOT NULL REFERENCES cloud_ai.worker_generations,
 secret_ref text NOT NULL CHECK (secret_ref ~ '^[A-Za-z0-9/_-]{1,160}$'),
 expires_at timestamptz NOT NULL,
 enrolled_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 revoked_at timestamptz,
 CHECK (expires_at > enrolled_at)
);
ALTER TABLE cloud_ai.controller_executions ADD COLUMN host_generation uuid;
ALTER TABLE cloud_ai.controller_executions ADD CHECK (host_generation IS NULL OR worker_id IS NOT NULL);
ALTER TABLE cloud_ai.controller_executions ADD FOREIGN KEY (host_generation, worker_id)
 REFERENCES cloud_ai.worker_generations (generation_id, worker_id);
REVOKE ALL ON cloud_ai.worker_generations, cloud_ai.worker_certificates FROM PUBLIC, cloud_ai_app;
