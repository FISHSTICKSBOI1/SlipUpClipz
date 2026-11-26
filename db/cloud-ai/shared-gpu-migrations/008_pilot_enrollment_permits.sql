-- Optional pilot migration. The controller authorizes independently verified keys.
-- The enrollment service can consume an authorization, and cannot create one.
CREATE TABLE cloud_ai.pilot_enrollment_permits (
    lease_id uuid PRIMARY KEY,
    group_id uuid UNIQUE NOT NULL,
    instance_id uuid NOT NULL,
    generation_id uuid UNIQUE NOT NULL REFERENCES cloud_ai.worker_generations,
    key_sha256 text NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
    nonce_sha256 text UNIQUE NOT NULL CHECK (nonce_sha256 ~ '^[0-9a-f]{64}$'),
    expires_at timestamptz NOT NULL,
    evidence_sha256 text UNIQUE CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    consumed_at timestamptz,
    CHECK ((consumed_at IS NULL) = (evidence_sha256 IS NULL))
);
REVOKE ALL ON cloud_ai.pilot_enrollment_permits FROM PUBLIC, cloud_ai_app,
    cloud_ai_gpu_controller, cloud_ai_enroller, cloud_ai_broker;

CREATE FUNCTION cloud_ai.lock_pilot_enrollment_window(
    target_lease uuid, target_group uuid, target_instance uuid, target_generation uuid, target_deadline bigint
) RETURNS timestamptz LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    lifecycle jsonb;
    worker cloud_ai.worker_generations%ROWTYPE;
BEGIN
    SELECT state INTO lifecycle FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    IF (lifecycle->'disabled' = 'false'::jsonb AND
        lifecycle #>> '{lease,id}' = target_lease::text AND
        lifecycle #>> '{lease,phase}' IN ('starting','allocating','downloading','initializing') AND
        lifecycle #>> '{lease,deadline}' = target_deadline::text AND
        lifecycle #>> '{lease,startupDeadline}' IS NOT NULL AND
        lifecycle #> '{saladPilot,consumed}' = 'true'::jsonb AND
        lifecycle #>> '{saladPilot,binding,leaseId}' = target_lease::text AND
        lifecycle #>> '{saladPilot,binding,groupId}' = target_group::text AND
        lifecycle #>> '{saladPilot,binding,deadline}' = lifecycle #>> '{lease,deadline}' AND
        lifecycle #> '{saladPilot,retired}' IS NULL AND
        lifecycle #> '{saladPilot,worker}' IS NULL) IS NOT TRUE THEN
        RETURN NULL;
    END IF;

    SELECT * INTO worker FROM cloud_ai.worker_generations
    WHERE generation_id = target_generation FOR UPDATE;
    IF NOT FOUND OR worker.invalidated_at IS NOT NULL OR worker.pod_id <> target_instance::text THEN
        RETURN NULL;
    END IF;
    RETURN to_timestamp(LEAST((lifecycle #>> '{lease,deadline}')::bigint,
        (lifecycle #>> '{lease,startupDeadline}')::bigint) / 1000.0);
END;
$$;
REVOKE ALL ON FUNCTION cloud_ai.lock_pilot_enrollment_window(uuid,uuid,uuid,uuid,bigint) FROM PUBLIC;

CREATE FUNCTION cloud_ai.authorize_pilot_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, key_digest text, nonce_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    deadline timestamptz;
    observed_at timestamptz;
BEGIN
    deadline := cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,target_generation,target_deadline);
    observed_at := clock_timestamp();
    IF deadline IS NULL OR observed_at >= deadline THEN RETURN false; END IF;

    INSERT INTO cloud_ai.pilot_enrollment_permits(lease_id,group_id,instance_id,generation_id,key_sha256,nonce_sha256,expires_at)
    VALUES(target_lease,target_group,target_instance,target_generation,key_digest,nonce_digest,
        LEAST(deadline,observed_at + interval '60 seconds'))
    ON CONFLICT DO NOTHING;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION cloud_ai.consume_pilot_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, key_digest text, nonce_digest text, evidence_digest text, evidence_until timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    deadline timestamptz;
    observed_at timestamptz;
BEGIN
    deadline := cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,target_generation,target_deadline);
    observed_at := clock_timestamp();
    IF deadline IS NULL OR evidence_digest IS NULL OR evidence_until IS NULL OR
        observed_at >= deadline OR observed_at >= evidence_until OR
        evidence_until > observed_at + interval '60 seconds' THEN RETURN false; END IF;

    UPDATE cloud_ai.pilot_enrollment_permits SET evidence_sha256 = evidence_digest, consumed_at = observed_at
    WHERE lease_id = target_lease AND group_id = target_group AND instance_id = target_instance AND
        generation_id = target_generation AND key_sha256 = key_digest AND nonce_sha256 = nonce_digest AND
        consumed_at IS NULL AND expires_at > observed_at;
    RETURN FOUND;
EXCEPTION WHEN unique_violation THEN
    -- A prior generation has consumed this evidence. Leave this permit intact.
    RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION cloud_ai.authorize_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION cloud_ai.consume_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.authorize_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text) TO cloud_ai_gpu_controller;
GRANT EXECUTE ON FUNCTION cloud_ai.consume_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz) TO cloud_ai_enroller;
