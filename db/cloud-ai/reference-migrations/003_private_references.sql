-- Prepared for separate approval. Run as the schema owner in one transaction.
-- An independent consent authority records the approved request digest after
-- verifying speaker evidence. The application cannot write this table.
CREATE TABLE cloud_ai.reference_consent_scopes (
 consent_id text PRIMARY KEY REFERENCES cloud_ai.consents,
 request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
 UNIQUE (consent_id, request_digest)
);

CREATE TABLE cloud_ai.reference_uploads (
 reference_id text PRIMARY KEY CHECK (reference_id ~ '^[A-Za-z0-9_-]{1,100}$'),
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 consent_id text NOT NULL UNIQUE,
 sha256 text NOT NULL,
 request_digest text NOT NULL,
 write_id uuid NOT NULL UNIQUE,
 state text NOT NULL DEFAULT 'issued' CHECK (state IN ('issued','writing','ready','claimed','retired','deleted')),
 expires_at timestamptz NOT NULL,
 cleanup_at timestamptz NOT NULL,
 FOREIGN KEY (consent_id, account_id, sha256) REFERENCES cloud_ai.consents(consent_id, account_id, reference_sha256),
 FOREIGN KEY (consent_id, request_digest) REFERENCES cloud_ai.reference_consent_scopes(consent_id, request_digest)
);
CREATE INDEX reference_uploads_cleanup_due ON cloud_ai.reference_uploads(cleanup_at, reference_id)
 WHERE state IN ('issued','writing','ready','retired');

REVOKE ALL ON cloud_ai.reference_consent_scopes, cloud_ai.reference_uploads FROM PUBLIC, cloud_ai_app;
GRANT SELECT ON cloud_ai.reference_consent_scopes, cloud_ai.reference_uploads TO cloud_ai_app;
GRANT INSERT (reference_id, account_id, consent_id, sha256, request_digest, write_id, expires_at, cleanup_at)
 ON cloud_ai.reference_uploads TO cloud_ai_app;
GRANT UPDATE (state, cleanup_at) ON cloud_ai.reference_uploads TO cloud_ai_app;

CREATE FUNCTION cloud_ai.guard_reference_upload() RETURNS trigger
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 DECLARE consent_deadline timestamptz; checked timestamptz;
 BEGIN
   IF TG_OP='INSERT' OR (OLD.state='issued' AND NEW.state='writing') THEN
     SELECT expires_at INTO consent_deadline FROM cloud_ai.consents
       WHERE consent_id=NEW.consent_id AND account_id=NEW.account_id AND reference_sha256=NEW.sha256
       AND status='verified' AND scope='voice-cloning' AND length(evidence_id)>0 FOR SHARE;
     checked := clock_timestamp();
     IF NOT FOUND OR NOT isfinite(NEW.expires_at) OR NEW.expires_at<=checked
        OR NEW.expires_at>LEAST(consent_deadline, checked+interval '5 minutes')
        OR NEW.cleanup_at IS DISTINCT FROM NEW.expires_at THEN
       RAISE EXCEPTION 'invalid_reference_grant' USING ERRCODE='23514';
     END IF;
     RETURN NEW;
   END IF;
   IF (OLD.state='issued' AND NEW.state IN ('writing','retired'))
      OR (OLD.state='writing' AND NEW.state='retired')
      OR (OLD.state='ready' AND NEW.state='retired')
      OR (OLD.state='retired' AND NEW.state IN ('retired','deleted')) THEN
     RETURN NEW;
   END IF;
   IF OLD.state='writing' AND NEW.state='ready' THEN
     PERFORM 1 FROM cloud_ai.media_references
       WHERE reference_id=NEW.reference_id AND account_id=NEW.account_id
       AND sha256=NEW.sha256 AND immutable_version='private:'||NEW.write_id::text;
     IF FOUND THEN RETURN NEW; END IF;
   END IF;
   IF (OLD.state='ready' AND NEW.state='claimed')
      OR (OLD.state='claimed' AND NEW.state='deleted') THEN
     PERFORM 1 FROM cloud_ai.media_references m JOIN cloud_ai.jobs j ON j.job_id=m.claimed_job_id
       WHERE m.reference_id=NEW.reference_id AND m.immutable_version='private:'||NEW.write_id::text
       AND j.reference_id=m.reference_id AND j.account_id=NEW.account_id AND j.consent_id=NEW.consent_id
       AND (NEW.state='claimed' OR (j.status NOT IN ('queued','running') AND j.provider_state<>'occupied'));
     IF FOUND THEN RETURN NEW; END IF;
   END IF;
   RAISE EXCEPTION 'invalid_reference_transition' USING ERRCODE='23514';
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.guard_reference_upload() FROM PUBLIC;
CREATE TRIGGER guard_reference_upload BEFORE INSERT OR UPDATE ON cloud_ai.reference_uploads
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_reference_upload();

-- Register metadata only for the exact, still-authorized writing attempt.
-- The runtime retains its existing inability to insert arbitrary reference rows.
CREATE FUNCTION cloud_ai.finish_reference_upload(target text, owner_id text, write_token uuid,
 bytes integer, duration double precision) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 DECLARE upload cloud_ai.reference_uploads%ROWTYPE; consent_deadline timestamptz; checked timestamptz;
 BEGIN
   IF target IS NULL OR owner_id IS NULL OR write_token IS NULL OR bytes IS NULL OR duration IS NULL
      OR bytes NOT BETWEEN 500 AND 1048576 OR duration NOT BETWEEN 800 AND 7000 THEN RETURN false; END IF;
   PERFORM account_id FROM cloud_ai.accounts WHERE account_id=owner_id FOR KEY SHARE;
   IF NOT FOUND THEN RETURN false; END IF;
   SELECT * INTO upload FROM cloud_ai.reference_uploads WHERE reference_id=target FOR UPDATE;
   IF NOT FOUND OR upload.account_id IS DISTINCT FROM owner_id OR upload.write_id IS DISTINCT FROM write_token
      OR upload.state<>'writing' THEN RETURN false; END IF;
   SELECT c.expires_at INTO consent_deadline FROM cloud_ai.consents c
     WHERE c.consent_id=upload.consent_id AND c.status='verified'
     AND c.scope='voice-cloning' AND length(c.evidence_id)>0 FOR SHARE;
   checked := clock_timestamp();
   IF NOT FOUND OR upload.expires_at<=checked OR consent_deadline<=checked THEN RETURN false; END IF;
   INSERT INTO cloud_ai.media_references(reference_id,account_id,sha256,byte_length,duration_ms,immutable_version,expires_at)
     VALUES(upload.reference_id,upload.account_id,upload.sha256,bytes,duration,'private:'||upload.write_id::text,upload.expires_at);
   UPDATE cloud_ai.reference_uploads SET state='ready' WHERE reference_id=target;
   RETURN true;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.finish_reference_upload(text,text,uuid,integer,double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.finish_reference_upload(text,text,uuid,integer,double precision) TO cloud_ai_app;

-- Explicitly granted only to a separately provisioned cleanup identity after review.
CREATE FUNCTION cloud_ai.confirm_reference_erasure(target text, write_token uuid) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 DECLARE changed text; claimed_job uuid;
 BEGIN
   IF EXISTS(SELECT 1 FROM cloud_ai.reference_uploads
      WHERE reference_id=target AND write_id=write_token AND state='deleted') THEN RETURN true; END IF;
   UPDATE cloud_ai.reference_uploads SET state='deleted'
     WHERE reference_id=target AND write_id=write_token AND state='retired'
     RETURNING reference_id INTO changed;
   IF FOUND THEN RETURN true; END IF;
   -- Lock the job first, matching the normal job lifecycle lock order.
   SELECT j.job_id INTO claimed_job FROM cloud_ai.jobs j
     JOIN cloud_ai.media_references m ON m.claimed_job_id=j.job_id AND m.reference_id=j.reference_id
     WHERE m.reference_id=target AND j.status NOT IN ('queued','running')
       AND j.provider_state<>'occupied' FOR UPDATE OF j;
   IF NOT FOUND THEN RETURN false; END IF;
   UPDATE cloud_ai.reference_uploads SET state='deleted'
     WHERE reference_id=target AND write_id=write_token AND state='claimed'
     RETURNING reference_id INTO changed;
   IF NOT FOUND THEN RETURN EXISTS(SELECT 1 FROM cloud_ai.reference_uploads
      WHERE reference_id=target AND write_id=write_token AND state='deleted'); END IF;
   UPDATE cloud_ai.jobs SET reference_pending=false WHERE job_id=claimed_job;
   RETURN true;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.confirm_reference_erasure(text,uuid) FROM PUBLIC,cloud_ai_app;

-- Column UPDATE grants cannot express a transition-specific privilege.
CREATE FUNCTION cloud_ai.restrict_reference_erasure() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   IF NEW.state='deleted' AND current_user<>(SELECT pg_get_userbyid(p.proowner)
       FROM pg_proc p WHERE p.oid='cloud_ai.confirm_reference_erasure(text,uuid)'::regprocedure) THEN
     RAISE EXCEPTION 'reference_erasure_role_required' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.restrict_reference_erasure() FROM PUBLIC;
CREATE TRIGGER restrict_reference_erasure BEFORE UPDATE ON cloud_ai.reference_uploads
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.restrict_reference_erasure();

-- Preserve historical rows but prevent new scoped jobs from taking a legacy reference.
CREATE FUNCTION cloud_ai.guard_scoped_job() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   IF TG_OP='UPDATE' THEN
     IF ROW(OLD.job_id,OLD.account_id,OLD.consent_id,OLD.reference_id,OLD.reference_sha256)
        IS DISTINCT FROM ROW(NEW.job_id,NEW.account_id,NEW.consent_id,NEW.reference_id,NEW.reference_sha256) THEN
       RAISE EXCEPTION 'immutable_job_reference' USING ERRCODE='23514';
     END IF;
     IF OLD.reference_pending AND NOT NEW.reference_pending
        AND EXISTS(SELECT 1 FROM cloud_ai.reference_uploads
          WHERE reference_id=NEW.reference_id AND state<>'deleted') THEN
       RAISE EXCEPTION 'reference_erasure_required' USING ERRCODE='23514';
     END IF;
   ELSIF (EXISTS(SELECT 1 FROM cloud_ai.reference_consent_scopes WHERE consent_id=NEW.consent_id)
          OR EXISTS(SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id=NEW.reference_id))
       AND NOT EXISTS(SELECT 1 FROM cloud_ai.reference_uploads u
          WHERE u.reference_id=NEW.reference_id AND u.account_id=NEW.account_id
          AND u.consent_id=NEW.consent_id AND u.sha256=NEW.reference_sha256
          AND u.state='ready' AND u.expires_at>clock_timestamp()
          AND EXISTS(SELECT 1 FROM cloud_ai.consents c WHERE c.consent_id=u.consent_id
            AND c.status='verified' AND c.expires_at>clock_timestamp())) THEN
     RAISE EXCEPTION 'scoped_reference_required' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.guard_scoped_job() FROM PUBLIC;
CREATE TRIGGER guard_scoped_job BEFORE INSERT OR UPDATE ON cloud_ai.jobs
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_scoped_job();

CREATE FUNCTION cloud_ai.check_scoped_job_text() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 DECLARE expected text; actual text;
 BEGIN
   SELECT s.request_digest INTO expected FROM cloud_ai.jobs j
     JOIN cloud_ai.reference_consent_scopes s USING(consent_id) WHERE j.job_id=NEW.job_id;
   IF FOUND THEN
     SELECT encode(sha256(convert_to('['||to_json(prompt)::text||','||to_json(ref_text)::text||']','UTF8')),'hex')
       INTO actual FROM cloud_ai.job_secrets WHERE job_id=NEW.job_id;
     IF actual IS DISTINCT FROM expected THEN
       RAISE EXCEPTION 'scoped_job_text_mismatch' USING ERRCODE='23514';
     END IF;
   END IF;
   RETURN NULL;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.check_scoped_job_text() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER scoped_job_text_required AFTER INSERT ON cloud_ai.jobs
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cloud_ai.check_scoped_job_text();
CREATE CONSTRAINT TRIGGER scoped_job_text_matches AFTER INSERT OR UPDATE ON cloud_ai.job_secrets
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cloud_ai.check_scoped_job_text();

-- The existing settlement path deletes prompts after setting a terminal status.
CREATE FUNCTION cloud_ai.guard_scoped_secret_delete() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   IF EXISTS(SELECT 1 FROM cloud_ai.jobs j JOIN cloud_ai.reference_consent_scopes USING(consent_id)
       WHERE j.job_id=OLD.job_id AND j.status IN ('queued','running')) THEN
     RAISE EXCEPTION 'active_scoped_job_requires_text' USING ERRCODE='23514';
   END IF;
   RETURN OLD;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.guard_scoped_secret_delete() FROM PUBLIC;
CREATE TRIGGER guard_scoped_secret_delete BEFORE DELETE ON cloud_ai.job_secrets
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_scoped_secret_delete();
