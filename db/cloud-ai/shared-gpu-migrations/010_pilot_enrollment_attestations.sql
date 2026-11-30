-- Optional isolated synthetic pilot. Reserve the mode before Start so the
-- legacy IMDS permit functions cannot authorize this lease while approval is pending.
CREATE TABLE cloud_ai.pilot_log_enrollment_runs (
    lease_id uuid PRIMARY KEY,
    group_id uuid UNIQUE NOT NULL,
    generation_id uuid UNIQUE NOT NULL,
    deadline bigint NOT NULL CHECK (deadline > 0),
    startup_deadline bigint NOT NULL CHECK (startup_deadline > 0 AND startup_deadline <= deadline),
    closed_at timestamptz,
    UNIQUE (lease_id, group_id, generation_id, deadline)
);

CREATE TABLE cloud_ai.pilot_enrollment_attestations (
    lease_id uuid PRIMARY KEY,
    attestation_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
    group_id uuid NOT NULL,
    instance_id uuid NOT NULL,
    machine_id text NOT NULL CHECK (machine_id ~ '^[A-Za-z0-9_-]{1,80}$'),
    generation_id uuid NOT NULL REFERENCES cloud_ai.worker_generations,
    deadline bigint NOT NULL,
    key_sha256 text UNIQUE NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
    attested_at timestamptz NOT NULL,
    approved_by_operator_at timestamptz NOT NULL CHECK (approved_by_operator_at >= attested_at),
    expires_at timestamptz NOT NULL CHECK (expires_at > approved_by_operator_at),
    status text NOT NULL CHECK (status IN ('active','consumed','revoked','compromised')),
    nonce text CHECK (nonce ~ '^[0-9a-f]{64}$'),
    FOREIGN KEY (lease_id, group_id, generation_id, deadline)
        REFERENCES cloud_ai.pilot_log_enrollment_runs (lease_id, group_id, generation_id, deadline),
    CHECK ((status = 'active') = (nonce IS NOT NULL))
);

REVOKE ALL ON cloud_ai.pilot_log_enrollment_runs, cloud_ai.pilot_enrollment_attestations
    FROM PUBLIC, cloud_ai_app, cloud_ai_gpu_controller, cloud_ai_enroller, cloud_ai_broker;
GRANT SELECT (lease_id, attestation_id, group_id, instance_id, machine_id, generation_id, deadline, key_sha256,
    attested_at, approved_by_operator_at, expires_at, status)
    ON cloud_ai.pilot_enrollment_attestations TO cloud_ai_enroller, cloud_ai_gpu_controller;

CREATE FUNCTION cloud_ai.reserve_pilot_log_enrollment(target_lease uuid, target_group uuid,
    target_generation uuid, target_deadline bigint, target_startup_deadline bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    lifecycle jsonb;
BEGIN
    PERFORM pg_advisory_xact_lock(724192, 5);
    SELECT state INTO lifecycle FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    IF (lifecycle->'disabled' = 'false'::jsonb AND lifecycle #>> '{lease,id}' = target_lease::text AND
        lifecycle #>> '{lease,deadline}' = target_deadline::text AND
        lifecycle #>> '{lease,startupDeadline}' = target_startup_deadline::text AND
        lifecycle #>> '{lease,phase}' IN ('starting','allocating','downloading','initializing') AND
        clock_timestamp() < to_timestamp(target_startup_deadline / 1000.0) AND
        clock_timestamp() < to_timestamp(target_deadline / 1000.0)) IS NOT TRUE OR EXISTS (
        SELECT 1 FROM cloud_ai.pilot_enrollment_permits
        WHERE lease_id = target_lease OR group_id = target_group OR generation_id = target_generation
    ) OR EXISTS (SELECT 1 FROM cloud_ai.worker_certificates WHERE generation_id = target_generation)
        THEN RETURN false; END IF;
    INSERT INTO cloud_ai.pilot_log_enrollment_runs(lease_id,group_id,generation_id,deadline,startup_deadline)
    VALUES(target_lease,target_group,target_generation,target_deadline,target_startup_deadline) ON CONFLICT DO NOTHING;
    RETURN FOUND;
END;
$$;

ALTER FUNCTION cloud_ai.authorize_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text)
    RENAME TO authorize_pilot_enrollment_008;
ALTER FUNCTION cloud_ai.consume_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz)
    RENAME TO consume_pilot_enrollment_008;
REVOKE ALL ON FUNCTION cloud_ai.authorize_pilot_enrollment_008(uuid,uuid,uuid,uuid,bigint,text,text)
    FROM cloud_ai_gpu_controller;
REVOKE ALL ON FUNCTION cloud_ai.consume_pilot_enrollment_008(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz)
    FROM cloud_ai_enroller;

CREATE FUNCTION cloud_ai.authorize_pilot_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, key_digest text, nonce_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,target_generation,target_deadline)
        IS NULL THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs
        WHERE lease_id = target_lease OR group_id = target_group OR generation_id = target_generation) AND NOT EXISTS (
        SELECT 1 FROM cloud_ai.pilot_enrollment_attestations a JOIN cloud_ai.pilot_log_enrollment_runs r
            USING (lease_id,group_id,generation_id,deadline)
        WHERE a.lease_id = target_lease AND a.group_id = target_group AND a.instance_id = target_instance AND
            a.generation_id = target_generation AND a.deadline = target_deadline AND a.key_sha256 = key_digest AND
            r.closed_at IS NULL AND a.status = 'active' AND a.expires_at > clock_timestamp() AND
            encode(sha256(convert_to(a.nonce,'UTF8')),'hex') = nonce_digest
    ) THEN RETURN false; END IF;
    RETURN cloud_ai.authorize_pilot_enrollment_008(target_lease,target_group,target_instance,target_generation,
        target_deadline,key_digest,nonce_digest);
END;
$$;

CREATE FUNCTION cloud_ai.approve_pilot_log_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, target_machine text, key_digest text, issued_nonce text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    window_end timestamptz;
    approved_at timestamptz;
BEGIN
    window_end := cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,
        target_generation,target_deadline);
    approved_at := date_trunc('milliseconds', clock_timestamp());
    IF window_end IS NULL OR clock_timestamp() >= window_end OR NOT EXISTS (
        SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs r WHERE r.lease_id = target_lease AND r.group_id = target_group
            AND r.generation_id = target_generation AND r.deadline = target_deadline AND r.closed_at IS NULL
            AND window_end = to_timestamp(r.startup_deadline / 1000.0)
    ) THEN RETURN false; END IF;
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
    RETURN true;
END;
$$;

CREATE FUNCTION cloud_ai.read_pilot_log_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, key_digest text)
RETURNS TABLE (lease_id uuid, attestation_id uuid, group_id uuid, instance_id uuid, machine_id text, generation_id uuid,
    deadline bigint, key_sha256 text, approved_by_operator_at timestamptz, expires_at timestamptz, nonce text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF (cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,target_generation,target_deadline)
        > clock_timestamp()) IS NOT TRUE THEN RETURN; END IF;
    RETURN QUERY SELECT a.lease_id,a.attestation_id,a.group_id,a.instance_id,a.machine_id,a.generation_id,a.deadline,
        a.key_sha256,a.approved_by_operator_at,a.expires_at,a.nonce
    FROM cloud_ai.pilot_enrollment_attestations a
    JOIN cloud_ai.pilot_log_enrollment_runs r ON r.lease_id = a.lease_id
    JOIN cloud_ai.pilot_enrollment_permits p ON p.lease_id = a.lease_id AND p.group_id = a.group_id AND
        p.instance_id = a.instance_id AND p.generation_id = a.generation_id AND p.key_sha256 = a.key_sha256
    WHERE a.lease_id = target_lease AND a.group_id = target_group AND a.instance_id = target_instance AND
        a.generation_id = target_generation AND a.deadline = target_deadline AND a.key_sha256 = key_digest AND
        r.closed_at IS NULL AND a.status = 'active' AND a.expires_at > clock_timestamp() AND
        p.consumed_at IS NULL AND p.expires_at > clock_timestamp();
END;
$$;

CREATE FUNCTION cloud_ai.consume_pilot_enrollment(target_lease uuid, target_group uuid, target_instance uuid,
    target_generation uuid, target_deadline bigint, key_digest text, nonce_digest text,
    evidence_digest text, evidence_until timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    attestation_expires timestamptz;
    attestation_evidence text;
BEGIN
    IF cloud_ai.lock_pilot_enrollment_window(target_lease,target_group,target_instance,target_generation,target_deadline)
        IS NULL THEN RETURN false; END IF;
    IF EXISTS (SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs
        WHERE lease_id = target_lease OR group_id = target_group OR generation_id = target_generation) THEN
        SELECT a.expires_at, encode(sha256(convert_to(a.attestation_id::text,'UTF8')),'hex')
            INTO attestation_expires, attestation_evidence FROM cloud_ai.read_pilot_log_enrollment(
            target_lease,target_group,target_instance,target_generation,target_deadline,key_digest) a;
        IF attestation_expires IS NULL OR evidence_until IS NULL OR
            evidence_digest IS DISTINCT FROM attestation_evidence THEN RETURN false; END IF;
        evidence_until := LEAST(evidence_until, attestation_expires);
    END IF;
    IF NOT cloud_ai.consume_pilot_enrollment_008(target_lease,target_group,target_instance,target_generation,
        target_deadline,key_digest,nonce_digest,evidence_digest,evidence_until) THEN RETURN false; END IF;
    IF attestation_expires IS NOT NULL THEN
        UPDATE cloud_ai.pilot_enrollment_attestations SET status = 'consumed', nonce = NULL WHERE lease_id = target_lease;
    END IF;
    RETURN true;
END;
$$;

CREATE FUNCTION cloud_ai.close_pilot_log_enrollment(target_lease uuid, target_group uuid, target_generation uuid,
    target_deadline bigint, compromised boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    -- Same generation fence as createWorkerGenerations.invalidate/enroll.
    PERFORM pg_advisory_xact_lock(724192, 5);
    PERFORM 1 FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    UPDATE cloud_ai.pilot_log_enrollment_runs SET closed_at = COALESCE(closed_at,clock_timestamp())
    WHERE lease_id = target_lease AND group_id = target_group AND generation_id = target_generation AND deadline = target_deadline;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE cloud_ai.worker_generations SET invalidated_at = clock_timestamp()
    WHERE generation_id = target_generation AND invalidated_at IS NULL;
    UPDATE cloud_ai.pilot_enrollment_attestations SET
        status = CASE WHEN compromised OR status = 'compromised' THEN 'compromised' ELSE 'revoked' END, nonce = NULL
    WHERE lease_id = target_lease;
    RETURN true;
END;
$$;

CREATE FUNCTION cloud_ai.fence_pilot_log_certificate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    r cloud_ai.pilot_log_enrollment_runs%ROWTYPE;
    observed_at timestamptz;
BEGIN
    PERFORM pg_advisory_xact_lock(724192, 5);
    SELECT * INTO r FROM cloud_ai.pilot_log_enrollment_runs WHERE generation_id = NEW.generation_id;
    IF NOT FOUND THEN RETURN NEW; END IF;

    PERFORM 1 FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    observed_at := clock_timestamp();
    IF r.closed_at IS NOT NULL OR NEW.expires_at > LEAST(observed_at + interval '10 minutes',
        to_timestamp(r.deadline / 1000.0)) OR NOT EXISTS (
        SELECT 1 FROM cloud_ai.pilot_enrollment_attestations a
        JOIN cloud_ai.worker_generations g USING (generation_id)
        WHERE a.lease_id = r.lease_id AND a.status = 'consumed' AND a.expires_at > observed_at AND
            g.invalidated_at IS NULL AND cloud_ai.lock_pilot_enrollment_window(
                a.lease_id,a.group_id,a.instance_id,a.generation_id,a.deadline) > observed_at
    ) OR EXISTS (
        SELECT 1 FROM cloud_ai.worker_certificates WHERE generation_id = NEW.generation_id
    ) THEN RAISE EXCEPTION 'pilot log certificate denied'; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER fence_pilot_log_certificate BEFORE INSERT ON cloud_ai.worker_certificates
    FOR EACH ROW EXECUTE FUNCTION cloud_ai.fence_pilot_log_certificate();

REVOKE ALL ON FUNCTION cloud_ai.reserve_pilot_log_enrollment(uuid,uuid,uuid,bigint,bigint),
    cloud_ai.approve_pilot_log_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text),
    cloud_ai.read_pilot_log_enrollment(uuid,uuid,uuid,uuid,bigint,text),
    cloud_ai.close_pilot_log_enrollment(uuid,uuid,uuid,bigint,boolean),
    cloud_ai.authorize_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text),
    cloud_ai.consume_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz),
    cloud_ai.fence_pilot_log_certificate() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.reserve_pilot_log_enrollment(uuid,uuid,uuid,bigint,bigint),
    cloud_ai.approve_pilot_log_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text),
    cloud_ai.close_pilot_log_enrollment(uuid,uuid,uuid,bigint,boolean),
    cloud_ai.authorize_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text) TO cloud_ai_gpu_controller;
GRANT EXECUTE ON FUNCTION cloud_ai.read_pilot_log_enrollment(uuid,uuid,uuid,uuid,bigint,text),
    cloud_ai.consume_pilot_enrollment(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamptz) TO cloud_ai_enroller;
