-- An attestation becomes usable only after its first reference binds both digests.
ALTER TABLE cloud_ai.consents ADD COLUMN consent_version text
  CHECK (consent_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$');

CREATE OR REPLACE FUNCTION cloud_ai.audit_consent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog AS $$
 BEGIN
   IF TG_OP='UPDATE' THEN
     IF NEW.consent_id<>OLD.consent_id OR NEW.account_id<>OLD.account_id
       OR NEW.scope<>OLD.scope OR NEW.evidence_id<>OLD.evidence_id OR NEW.expires_at<>OLD.expires_at
       OR NEW.consent_version IS DISTINCT FROM OLD.consent_version
       OR (OLD.status='revoked' AND NEW.status<>'revoked')
       OR (NEW.reference_sha256<>OLD.reference_sha256 AND NOT (
         OLD.consent_version IS NOT NULL AND OLD.reference_sha256=repeat('0',64)
         AND OLD.status='verified' AND NEW.status='verified'
       )) THEN
       RAISE EXCEPTION 'consent_immutable' USING ERRCODE='23514';
     END IF;
     IF OLD.status=NEW.status THEN RETURN NEW; END IF;
   END IF;
   INSERT INTO cloud_ai.consent_audit(audit_id,consent_id,action,evidence_id,recorded_at)
     VALUES(pg_catalog.gen_random_uuid(),NEW.consent_id,NEW.status,NEW.evidence_id,CURRENT_TIMESTAMP);
   RETURN NEW;
 END $$;

CREATE FUNCTION cloud_ai.record_speaker_attestation(owner_id text, version text)
 RETURNS TABLE(consent_id text, expires_at timestamptz)
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
   INSERT INTO cloud_ai.consents AS c
     (consent_id,account_id,reference_sha256,scope,status,evidence_id,expires_at,consent_version)
   SELECT new_id,owner_id,repeat('0',64),'voice-cloning','verified',
     'speaker-attestation:' || new_id,clock_timestamp()+interval '15 minutes',version
   FROM (SELECT pg_catalog.gen_random_uuid()::text AS new_id) id
   WHERE version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'
   RETURNING c.consent_id,c.expires_at
 $$;

CREATE FUNCTION cloud_ai.bind_speaker_attestation(target text, owner_id text, ref_hash text, request_hash text)
 RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   UPDATE cloud_ai.consents SET reference_sha256=ref_hash
   WHERE consent_id=target AND account_id=owner_id AND consent_version IS NOT NULL
     AND status='verified' AND expires_at>clock_timestamp()
     AND reference_sha256=repeat('0',64) AND ref_hash<>repeat('0',64);
   IF FOUND THEN
     INSERT INTO cloud_ai.reference_consent_scopes(consent_id,request_digest) VALUES(target,request_hash);
   END IF;
 END $$;

CREATE FUNCTION cloud_ai.revoke_speaker_consent(target text, owner_id text)
 RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 BEGIN
   UPDATE cloud_ai.consents SET status='revoked'
   WHERE consent_id=target AND account_id=owner_id AND status='verified';
   IF FOUND THEN RETURN true; END IF;
   RETURN EXISTS(SELECT 1 FROM cloud_ai.consents WHERE consent_id=target AND account_id=owner_id AND status='revoked');
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.record_speaker_attestation(text,text),
 cloud_ai.bind_speaker_attestation(text,text,text,text), cloud_ai.revoke_speaker_consent(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.record_speaker_attestation(text,text),
 cloud_ai.bind_speaker_attestation(text,text,text,text), cloud_ai.revoke_speaker_consent(text,text) TO cloud_ai_app;

ALTER TABLE cloud_ai.jobs ADD COLUMN updated_at timestamptz;
CREATE FUNCTION cloud_ai.timestamp_job_status() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
 BEGIN
   IF OLD.status<>NEW.status THEN
     NEW.updated_at=GREATEST(COALESCE(OLD.updated_at, OLD.created_at), COALESCE(NEW.finished_at, clock_timestamp()));
   END IF;
   RETURN NEW;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.timestamp_job_status() FROM PUBLIC;
CREATE TRIGGER timestamp_job_status BEFORE UPDATE OF status ON cloud_ai.jobs
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.timestamp_job_status();
