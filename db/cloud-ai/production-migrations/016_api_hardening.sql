ALTER TABLE cloud_ai.account_deletion_requests ADD COLUMN completed_at timestamptz;
GRANT UPDATE (completed_at) ON cloud_ai.account_deletion_requests TO cloud_ai_app;
CREATE INDEX deletion_requests_pending ON cloud_ai.account_deletion_requests(requested_at,request_id)
 WHERE completed_at IS NULL;

CREATE TABLE cloud_ai.reference_submissions (
 submission_id uuid PRIMARY KEY,
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 submitted_at timestamptz NOT NULL
);
CREATE INDEX reference_submissions_recent ON cloud_ai.reference_submissions(account_id,submitted_at);
CREATE INDEX reference_submissions_age ON cloud_ai.reference_submissions(submitted_at);
CREATE INDEX job_submissions_age ON cloud_ai.account_submissions(submitted_at);
REVOKE ALL ON cloud_ai.reference_submissions FROM PUBLIC, cloud_ai_app;
GRANT SELECT, INSERT, DELETE ON cloud_ai.reference_submissions TO cloud_ai_app;

ALTER TABLE cloud_ai.jobs ADD COLUMN scrubbed_at timestamptz,
 ALTER COLUMN idempotency_key DROP NOT NULL,
 ALTER COLUMN fingerprint DROP NOT NULL,
 ALTER COLUMN reference_id DROP NOT NULL,
 ALTER COLUMN reference_sha256 DROP NOT NULL,
 ALTER COLUMN consent_id DROP NOT NULL,
 ADD CHECK (
   (scrubbed_at IS NULL AND idempotency_key IS NOT NULL AND fingerprint IS NOT NULL
    AND reference_id IS NOT NULL AND reference_sha256 IS NOT NULL AND consent_id IS NOT NULL)
   OR (scrubbed_at IS NOT NULL AND idempotency_key IS NULL AND fingerprint IS NULL
    AND reference_id IS NULL AND reference_sha256 IS NULL AND consent_id IS NULL
    AND finished_at IS NOT NULL AND NOT reference_pending AND NOT output_pending
    AND provider_state<>'occupied' AND write_state<>'pending')
 );
CREATE INDEX jobs_scrub_due ON cloud_ai.jobs(finished_at,job_id)
 WHERE finished_at IS NOT NULL AND scrubbed_at IS NULL;
CREATE INDEX reference_uploads_account ON cloud_ai.reference_uploads(account_id,reference_id);
CREATE INDEX reference_media_account ON cloud_ai.media_references(account_id,reference_id);
CREATE INDEX private_media_account ON cloud_ai.private_media_objects(account_id,object_key)
 WHERE ciphertext IS NOT NULL;
GRANT DELETE ON cloud_ai.media_references, cloud_ai.reference_uploads, cloud_ai.reference_consent_scopes,
 cloud_ai.job_writes, cloud_ai.job_executions, cloud_ai.outbox TO cloud_ai_app;

-- Keep the new erasure grants from removing live authorization and write state.
CREATE FUNCTION cloud_ai.guard_maintenance_erasure() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   IF TG_TABLE_NAME='reference_consent_scopes' THEN
     IF NOT EXISTS(SELECT FROM cloud_ai.consents c WHERE c.consent_id=OLD.consent_id
       AND (c.expires_at<=clock_timestamp() OR EXISTS(
         SELECT FROM cloud_ai.account_deletion_requests d WHERE d.account_id=c.account_id))) THEN
       RAISE EXCEPTION 'live_consent_scope' USING ERRCODE='23514';
     END IF;
   ELSIF TG_TABLE_NAME='reference_uploads' THEN
     IF OLD.state<>'deleted' OR EXISTS(SELECT FROM cloud_ai.jobs WHERE reference_id=OLD.reference_id) THEN
       RAISE EXCEPTION 'live_reference_upload' USING ERRCODE='23514';
     END IF;
   ELSIF TG_TABLE_NAME='media_references' THEN
     IF OLD.claimed_job_id IS NOT NULL OR EXISTS(SELECT FROM cloud_ai.reference_uploads
       WHERE reference_id=OLD.reference_id AND state<>'deleted') THEN
       RAISE EXCEPTION 'live_reference_media' USING ERRCODE='23514';
     END IF;
   ELSE
     IF NOT EXISTS(SELECT FROM cloud_ai.jobs j WHERE j.job_id=OLD.job_id AND j.finished_at IS NOT NULL
       AND NOT j.reference_pending AND NOT j.output_pending AND j.provider_state<>'occupied' AND j.write_state<>'pending') THEN
       RAISE EXCEPTION 'live_job_lifecycle' USING ERRCODE='23514';
     END IF;
     IF TG_TABLE_NAME='job_writes' THEN
       IF EXISTS(SELECT FROM cloud_ai.private_media_objects m WHERE m.write_id=OLD.write_id AND m.ciphertext IS NOT NULL) THEN
         RAISE EXCEPTION 'output_erasure_required' USING ERRCODE='23514';
       END IF;
     END IF;
   END IF;
   RETURN OLD;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.guard_maintenance_erasure() FROM PUBLIC;
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.reference_consent_scopes
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.reference_uploads
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.media_references
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.job_executions
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.job_writes
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();
CREATE TRIGGER guard_maintenance_erasure BEFORE DELETE ON cloud_ai.outbox
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.guard_maintenance_erasure();

CREATE OR REPLACE FUNCTION cloud_ai.guard_scoped_job() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   IF TG_OP='UPDATE' THEN
     IF OLD.scrubbed_at IS NOT NULL THEN
       IF NEW IS DISTINCT FROM OLD THEN
         RAISE EXCEPTION 'immutable_job_tombstone' USING ERRCODE='23514';
       END IF;
       RETURN NEW;
     END IF;
     IF NEW.scrubbed_at IS NOT NULL THEN
       IF ROW(NEW.job_id,NEW.account_id,NEW.cost,NEW.status)
            IS DISTINCT FROM ROW(OLD.job_id,OLD.account_id,OLD.cost,OLD.status)
          OR OLD.finished_at IS NULL OR OLD.reference_pending OR OLD.output_pending
          OR OLD.provider_state='occupied' OR OLD.write_state='pending'
          OR EXISTS(SELECT 1 FROM cloud_ai.job_writes WHERE job_id=OLD.job_id)
          OR EXISTS(SELECT 1 FROM cloud_ai.job_executions WHERE job_id=OLD.job_id)
          OR EXISTS(SELECT 1 FROM cloud_ai.job_secrets WHERE job_id=OLD.job_id)
          OR EXISTS(SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id=OLD.reference_id AND state<>'deleted') THEN
         RAISE EXCEPTION 'ineligible_job_scrub' USING ERRCODE='23514';
       END IF;
       RETURN NEW;
     END IF;
     IF ROW(OLD.job_id,OLD.account_id,OLD.consent_id,OLD.reference_id,OLD.reference_sha256)
        IS DISTINCT FROM ROW(NEW.job_id,NEW.account_id,NEW.consent_id,NEW.reference_id,NEW.reference_sha256) THEN
       RAISE EXCEPTION 'immutable_job_reference' USING ERRCODE='23514';
     END IF;
     IF OLD.reference_pending AND NOT NEW.reference_pending
        AND EXISTS(SELECT 1 FROM cloud_ai.reference_uploads
          WHERE reference_id=NEW.reference_id AND state<>'deleted') THEN
       RAISE EXCEPTION 'reference_erasure_required' USING ERRCODE='23514';
     END IF;
   ELSIF NEW.scrubbed_at IS NOT NULL OR (
       (EXISTS(SELECT 1 FROM cloud_ai.reference_consent_scopes WHERE consent_id=NEW.consent_id)
          OR EXISTS(SELECT 1 FROM cloud_ai.reference_uploads WHERE reference_id=NEW.reference_id))
       AND NOT EXISTS(SELECT 1 FROM cloud_ai.reference_uploads u
          WHERE u.reference_id=NEW.reference_id AND u.account_id=NEW.account_id
          AND u.consent_id=NEW.consent_id AND u.sha256=NEW.reference_sha256
          AND u.state='ready' AND u.expires_at>clock_timestamp()
          AND EXISTS(SELECT 1 FROM cloud_ai.consents c WHERE c.consent_id=u.consent_id
            AND c.status='verified' AND c.expires_at>clock_timestamp()))) THEN
     RAISE EXCEPTION 'scoped_reference_required' USING ERRCODE='23514';
   END IF;
   RETURN NEW;
 END $$;

CREATE TABLE cloud_ai.account_events (
 event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK (kind IN ('credits.granted','credits.reversed','data.deleted',
   'job.succeeded','job.failed','job.cancelled')),
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 subject_id uuid NOT NULL,
 credits bigint,
 UNIQUE (kind,subject_id),
 CHECK ((credits IS NOT NULL)=(kind IN ('credits.granted','credits.reversed','job.succeeded'))),
 CHECK (credits BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE cloud_ai.event_deliveries (
 event_id uuid NOT NULL REFERENCES cloud_ai.account_events,
 consumer text NOT NULL CHECK (consumer IN ('04','05')),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 lease_id uuid,
 lease_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
 delivered_at timestamptz,
 dead_at timestamptz,
 PRIMARY KEY (event_id,consumer),
 CHECK ((lease_id IS NULL)=(lease_until IS NULL)),
 CHECK (delivered_at IS NULL OR dead_at IS NULL),
 CHECK ((delivered_at IS NULL AND dead_at IS NULL) OR lease_id IS NULL)
);
CREATE INDEX event_deliveries_due ON cloud_ai.event_deliveries(consumer,available_at,event_id)
 WHERE delivered_at IS NULL AND dead_at IS NULL;
REVOKE ALL ON cloud_ai.account_events, cloud_ai.event_deliveries FROM PUBLIC, cloud_ai_app;
GRANT SELECT, INSERT ON cloud_ai.account_events, cloud_ai.event_deliveries TO cloud_ai_app;
GRANT UPDATE (available_at,lease_id,lease_until,attempts,delivered_at,dead_at)
 ON cloud_ai.event_deliveries TO cloud_ai_app;
