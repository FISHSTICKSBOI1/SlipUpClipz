-- Optional isolated pilot only. A Step 5 reservation starts without an enrollment window.
ALTER TABLE cloud_ai.pilot_log_enrollment_runs
    ADD COLUMN running_anchor boolean NOT NULL DEFAULT false,
    ADD COLUMN start_requested_at bigint,
    ADD COLUMN running_at bigint,
    ADD COLUMN running_monotonic double precision,
    ADD COLUMN running_instance uuid,
    ADD COLUMN running_machine text,
    ADD COLUMN attestation_cutoff bigint,
    ADD COLUMN run_deadline bigint;

CREATE FUNCTION cloud_ai.reserve_pilot_running_anchor(target_lease uuid, target_group uuid,
    target_generation uuid, hard_ceiling bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF NOT cloud_ai.reserve_pilot_log_enrollment(target_lease,target_group,target_generation,hard_ceiling,hard_ceiling)
        THEN RETURN false; END IF;
    UPDATE cloud_ai.pilot_log_enrollment_runs SET running_anchor = true WHERE lease_id = target_lease;
    RETURN true;
END;
$$;

CREATE FUNCTION cloud_ai.latch_pilot_running_anchor(target_lease uuid, target_group uuid, target_generation uuid,
    hard_ceiling bigint, start_at bigint, seen_at bigint, seen_monotonic double precision,
    instance_id uuid, machine_id text, attestation_ms bigint, tail_ms bigint)
RETURNS TABLE (attestation_cutoff bigint, run_deadline bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    lifecycle jsonb;
    cutoff bigint;
    effective_deadline bigint;
    db_now timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(724192, 5);
    SELECT state INTO lifecycle FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    db_now := clock_timestamp();
    IF (lifecycle->'disabled' = 'false'::jsonb AND
        lifecycle #>> '{lease,id}' = target_lease::text AND
        lifecycle #>> '{lease,deadline}' = hard_ceiling::text AND
        lifecycle #> '{saladPilot,consumed}' = 'true'::jsonb AND
        lifecycle #> '{saladPilot,retired}' IS NULL AND
        lifecycle #>> '{saladPilot,binding,leaseId}' = target_lease::text AND
        lifecycle #>> '{saladPilot,binding,groupId}' = target_group::text AND
        lifecycle #>> '{saladPilot,binding,deadline}' = hard_ceiling::text AND
        start_at > 0 AND start_at <= seen_at AND to_timestamp(seen_at / 1000.0) <= db_now AND seen_at < hard_ceiling AND
        seen_monotonic >= 0 AND seen_monotonic < 'Infinity'::double precision AND
        instance_id IS NOT NULL AND machine_id ~ '^[A-Za-z0-9_-]{1,80}$' AND
        attestation_ms > 0 AND tail_ms > 0) IS NOT TRUE THEN RETURN; END IF;
    cutoff := seen_at + LEAST(hard_ceiling - seen_at,attestation_ms);
    effective_deadline := (cutoff + LEAST(hard_ceiling - cutoff,tail_ms)) / 1000 * 1000;
    IF db_now >= to_timestamp(cutoff / 1000.0) THEN RETURN; END IF;
    UPDATE cloud_ai.pilot_log_enrollment_runs SET start_requested_at = start_at, running_at = seen_at,
        running_monotonic = seen_monotonic, running_instance = instance_id, running_machine = machine_id,
        attestation_cutoff = cutoff, run_deadline = effective_deadline
    WHERE lease_id = target_lease AND group_id = target_group AND generation_id = target_generation AND
        deadline = hard_ceiling AND running_anchor AND running_at IS NULL AND closed_at IS NULL;
    IF FOUND THEN RETURN QUERY SELECT cutoff,effective_deadline; END IF;
END;
$$;

REVOKE ALL ON FUNCTION cloud_ai.reserve_pilot_running_anchor(uuid,uuid,uuid,bigint),
    cloud_ai.latch_pilot_running_anchor(uuid,uuid,uuid,bigint,bigint,bigint,double precision,uuid,text,bigint,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.reserve_pilot_running_anchor(uuid,uuid,uuid,bigint),
    cloud_ai.latch_pilot_running_anchor(uuid,uuid,uuid,bigint,bigint,bigint,double precision,uuid,text,bigint,bigint)
    TO cloud_ai_gpu_controller;

CREATE OR REPLACE FUNCTION cloud_ai.lock_pilot_enrollment_window(
    target_lease uuid, target_group uuid, target_instance uuid, target_generation uuid, target_deadline bigint
) RETURNS timestamptz LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
    lifecycle jsonb;
    r cloud_ai.pilot_log_enrollment_runs%ROWTYPE;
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
    SELECT * INTO r FROM cloud_ai.pilot_log_enrollment_runs WHERE lease_id = target_lease;
    IF r.running_anchor THEN
        IF r.closed_at IS NOT NULL OR r.group_id <> target_group OR r.generation_id <> target_generation OR
            r.deadline <> target_deadline OR r.running_instance IS DISTINCT FROM target_instance THEN RETURN NULL; END IF;
        RETURN to_timestamp(r.attestation_cutoff / 1000.0);
    END IF;
    RETURN to_timestamp(LEAST((lifecycle #>> '{lease,deadline}')::bigint,
        (lifecycle #>> '{lease,startupDeadline}')::bigint) / 1000.0);
END;
$$;

CREATE OR REPLACE FUNCTION cloud_ai.approve_pilot_log_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, target_machine text, key_digest text, issued_nonce text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    window_end timestamptz;
    approved_at timestamptz;
    anchored boolean;
BEGIN
    window_end := cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,
        target_generation,target_deadline);
    approved_at := date_trunc('milliseconds', clock_timestamp());
    IF window_end IS NULL OR clock_timestamp() >= window_end THEN RETURN false; END IF;
    SELECT r.running_anchor INTO anchored FROM cloud_ai.pilot_log_enrollment_runs r WHERE r.lease_id = target_lease AND r.group_id = target_group
            AND r.generation_id = target_generation AND r.deadline = target_deadline AND r.closed_at IS NULL
            AND ((NOT r.running_anchor AND window_end = to_timestamp(r.startup_deadline / 1000.0)) OR
                (r.running_anchor AND r.running_machine = target_machine AND
                    clock_timestamp() < to_timestamp(r.run_deadline / 1000.0)));
    IF NOT FOUND THEN RETURN false; END IF;
    -- Enrollment issuedAt starts here, after the operator and final provider checks.
    INSERT INTO cloud_ai.pilot_enrollment_attestations(lease_id,group_id,instance_id,machine_id,generation_id,
        deadline,key_sha256,attested_at,approved_by_operator_at,expires_at,status,nonce)
    VALUES(target_lease,target_group,target_instance,target_machine,target_generation,target_deadline,key_digest,
        approved_at,approved_at,LEAST(window_end,approved_at + interval '60 seconds'),'active',issued_nonce)
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN RETURN false; END IF;
    IF NOT cloud_ai.authorize_pilot_enrollment(target_lease,target_group,target_instance,target_generation,target_deadline,
        key_digest,encode(sha256(convert_to(issued_nonce,'UTF8')),'hex')) THEN
        RAISE EXCEPTION 'pilot log permit was not authorized';
    END IF;
    IF anchored THEN
        UPDATE cloud_ai.pilot_enrollment_permits
        SET expires_at = LEAST(window_end,approved_at + interval '60 seconds')
        WHERE lease_id = target_lease;
    END IF;
    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION cloud_ai.fence_pilot_log_certificate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    r cloud_ai.pilot_log_enrollment_runs%ROWTYPE;
    current_lease text;
    observed_at timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(724192, 5);
    SELECT state #>> '{lease,id}' INTO current_lease FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    SELECT * INTO r FROM cloud_ai.pilot_log_enrollment_runs WHERE generation_id = NEW.generation_id;
    IF NOT FOUND THEN
        IF EXISTS (SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs WHERE lease_id::text = current_lease) THEN
            RAISE EXCEPTION 'pilot log certificate denied';
        END IF;
    ELSE
        observed_at := clock_timestamp();
        IF (r.running_anchor AND (r.running_at IS NULL OR
            observed_at >= to_timestamp(LEAST(r.attestation_cutoff,r.run_deadline) / 1000.0) OR
            NEW.expires_at > LEAST(observed_at + interval '540 seconds',to_timestamp(r.run_deadline / 1000.0)))) OR
            r.closed_at IS NOT NULL OR NEW.pin IS DISTINCT FROM encode(sha256(NEW.certificate_der),'hex') OR
            NEW.expires_at > LEAST(observed_at + interval '10 minutes', to_timestamp(r.deadline / 1000.0)) OR
            NOT EXISTS (
                SELECT 1 FROM cloud_ai.pilot_enrollment_attestations a
                JOIN cloud_ai.worker_generations g USING (generation_id)
                WHERE a.lease_id = r.lease_id AND a.status = 'consumed' AND a.expires_at > observed_at AND
                    a.key_sha256 = cloud_ai.certificate_spki_sha256(NEW.certificate_der) AND
                    g.invalidated_at IS NULL AND cloud_ai.lock_pilot_enrollment_window(
                        a.lease_id,a.group_id,a.instance_id,a.generation_id,a.deadline) > observed_at
            ) OR EXISTS (SELECT 1 FROM cloud_ai.worker_certificates WHERE generation_id = NEW.generation_id)
        THEN RAISE EXCEPTION 'pilot log certificate denied'; END IF;
    END IF;
    NEW.certificate_der := NULL;
    RETURN NEW;
END;
$$;
