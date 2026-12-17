-- Certificate registration takes DER so the database can bind the actual certificate key.
ALTER TABLE cloud_ai.worker_certificates ADD COLUMN certificate_der bytea;
REVOKE INSERT ON cloud_ai.worker_certificates FROM cloud_ai_enroller;

-- Return the end offset and value offset of one bounded, definite-length DER field.
CREATE FUNCTION cloud_ai.certificate_der_field(der bytea, start_at integer, boundary integer, tag integer,
    OUT end_at integer, OUT value_at integer)
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
DECLARE
    size integer;
    octets integer;
BEGIN
    IF start_at + 2 > boundary OR get_byte(der,start_at) <> tag THEN
        RAISE EXCEPTION 'pilot log certificate denied';
    END IF;
    value_at := start_at + 2;
    size := get_byte(der,start_at + 1);
    IF size >= 128 THEN
        octets := size - 128;
        IF octets NOT BETWEEN 1 AND 3 OR value_at + octets > boundary OR get_byte(der,value_at) = 0 THEN
            RAISE EXCEPTION 'pilot log certificate denied';
        END IF;
        size := 0;
        FOR i IN 1..octets LOOP
            size := size * 256 + get_byte(der,value_at);
            value_at := value_at + 1;
        END LOOP;
        IF size < 128 THEN RAISE EXCEPTION 'pilot log certificate denied'; END IF;
    END IF;
    end_at := value_at + size;
    IF end_at > boundary THEN RAISE EXCEPTION 'pilot log certificate denied'; END IF;
END;
$$;

CREATE FUNCTION cloud_ai.certificate_spki_sha256(der bytea)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
DECLARE
    cert record;
    tbs record;
    field_end integer;
    pos integer;
    tag integer;
BEGIN
    SELECT * INTO cert FROM cloud_ai.certificate_der_field(der,0,length(der),48);
    IF cert.end_at <> length(der) THEN RAISE EXCEPTION 'pilot log certificate denied'; END IF;
    SELECT * INTO tbs FROM cloud_ai.certificate_der_field(der,cert.value_at,cert.end_at,48);
    pos := tbs.value_at;
    IF pos < tbs.end_at AND get_byte(der,pos) = 160 THEN
        SELECT end_at INTO pos FROM cloud_ai.certificate_der_field(der,pos,tbs.end_at,160);
    END IF;
    -- TBSCertificate fields preceding subjectPublicKeyInfo.
    FOREACH tag IN ARRAY ARRAY[2,48,48,48,48] LOOP
        SELECT end_at INTO pos FROM cloud_ai.certificate_der_field(der,pos,tbs.end_at,tag);
    END LOOP;
    SELECT end_at INTO field_end FROM cloud_ai.certificate_der_field(der,pos,tbs.end_at,48);
    RETURN encode(sha256(substring(der FROM pos + 1 FOR field_end - pos)),'hex');
END;
$$;

CREATE FUNCTION cloud_ai.fence_pilot_log_generation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
    current_lease text;
BEGIN
    PERFORM pg_advisory_xact_lock(724192, 5);
    SELECT state #>> '{lease,id}' INTO current_lease FROM cloud_ai.shared_gpu WHERE singleton FOR UPDATE;
    IF EXISTS (SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs r
        WHERE (r.lease_id::text = current_lease AND r.generation_id <> NEW.generation_id) OR
            (r.generation_id = NEW.generation_id AND (r.closed_at IS NOT NULL OR
                r.lease_id::text IS DISTINCT FROM current_lease))) THEN
        RAISE EXCEPTION 'pilot log generation denied';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER fence_pilot_log_generation BEFORE INSERT ON cloud_ai.worker_generations
    FOR EACH ROW EXECUTE FUNCTION cloud_ai.fence_pilot_log_generation();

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
        IF r.closed_at IS NOT NULL OR NEW.pin IS DISTINCT FROM encode(sha256(NEW.certificate_der),'hex') OR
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

CREATE FUNCTION cloud_ai.register_worker_certificate(target_generation uuid, der bytea, target_secret_ref text,
    target_expiry timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    INSERT INTO cloud_ai.worker_certificates (pin,generation_id,secret_ref,expires_at,certificate_der)
    VALUES (encode(sha256(der),'hex'),target_generation,target_secret_ref,target_expiry,der);
$$;

CREATE FUNCTION cloud_ai.preserve_worker_invalidation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.invalidated_at IS NOT NULL AND NEW.invalidated_at IS DISTINCT FROM OLD.invalidated_at THEN
        RAISE EXCEPTION 'worker generation invalidation is irreversible';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER preserve_worker_invalidation BEFORE UPDATE ON cloud_ai.worker_generations
    FOR EACH ROW EXECUTE FUNCTION cloud_ai.preserve_worker_invalidation();

CREATE FUNCTION cloud_ai.worker_generation_enrollment_open(target_generation uuid)
RETURNS boolean LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog AS $$
    SELECT NOT EXISTS (
        SELECT 1 FROM cloud_ai.pilot_log_enrollment_runs r
        LEFT JOIN cloud_ai.pilot_enrollment_attestations a USING (lease_id,group_id,generation_id,deadline)
        WHERE r.generation_id = target_generation AND
            (r.closed_at IS NOT NULL OR a.status IS DISTINCT FROM 'consumed')
    );
$$;

REVOKE ALL ON FUNCTION cloud_ai.certificate_der_field(bytea,integer,integer,integer),
    cloud_ai.certificate_spki_sha256(bytea), cloud_ai.fence_pilot_log_generation(),
    cloud_ai.register_worker_certificate(uuid,bytea,text,timestamptz),
    cloud_ai.preserve_worker_invalidation(), cloud_ai.worker_generation_enrollment_open(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.register_worker_certificate(uuid,bytea,text,timestamptz) TO cloud_ai_enroller;
GRANT EXECUTE ON FUNCTION cloud_ai.worker_generation_enrollment_open(uuid) TO cloud_ai_gpu_controller, cloud_ai_enroller;
