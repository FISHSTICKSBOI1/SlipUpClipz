\set ON_ERROR_STOP on
-- Use only in the disposable cluster initialized by the test procedure.
DO $$ BEGIN
 IF current_user<>'scratch_admin' OR current_database()<>'postgres'
    OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet
    OR inet_server_port() NOT BETWEEN 49152 AND 65535
    OR current_setting('data_directory') !~ '[/\\]slipupclipz-003-test-[0-9a-f]{32}$'
    OR to_regnamespace('cloud_ai') IS NOT NULL THEN
   RAISE EXCEPTION 'disposable PostgreSQL cluster required';
 END IF;
END $$;
BEGIN;
CREATE ROLE cloud_ai_migrator;
CREATE ROLE cloud_ai_app;
CREATE ROLE cloud_ai_cleanup;
CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator;
GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app,cloud_ai_cleanup;
SET ROLE cloud_ai_migrator;
\ir ../../db/cloud-ai/migrations/001_cloud_ai.sql
\ir ../../db/cloud-ai/controller-migrations/002_controller.sql
INSERT INTO cloud_ai.accounts(account_id,balance) VALUES ('test-owner',5);
INSERT INTO cloud_ai.consents VALUES
 ('test-consent','test-owner',repeat('a',64),'voice-cloning','verified','synthetic',clock_timestamp()+interval '3 minutes'),
 ('test-expiry','test-owner',repeat('b',64),'voice-cloning','verified','synthetic',clock_timestamp()+interval '3 minutes');
INSERT INTO cloud_ai.media_references
 VALUES ('legacy-ref','test-owner',repeat('a',64),48044,1000,'legacy',clock_timestamp()+interval '2 minutes',NULL);
SAVEPOINT migration_003;
\ir ../../db/cloud-ai/reference-migrations/003_private_references.sql
ROLLBACK TO migration_003;
DO $$ BEGIN
 IF to_regclass('cloud_ai.reference_uploads') IS NOT NULL THEN RAISE EXCEPTION 'rollback leaked table'; END IF;
END $$;
\ir ../../db/cloud-ai/reference-migrations/003_private_references.sql
INSERT INTO cloud_ai.reference_consent_scopes VALUES
 ('test-consent',encode(sha256(convert_to('["test","ref"]','UTF8')),'hex')),
 ('test-expiry',repeat('b',64));
GRANT EXECUTE ON FUNCTION cloud_ai.confirm_reference_erasure(text,uuid) TO cloud_ai_cleanup;
SET ROLE cloud_ai_app;
DO $$
DECLARE expiry timestamptz := clock_timestamp()+interval '1 minute';
DECLARE token uuid := '10000000-0000-4000-8000-000000000001';
DECLARE valid_job uuid := gen_random_uuid();
BEGIN
 BEGIN
   INSERT INTO cloud_ai.reference_uploads
     (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at) VALUES
     ('test-ref','test-owner','test-consent',repeat('a',64),
       encode(sha256(convert_to('["test","ref"]','UTF8')),'hex'),token,'infinity','infinity');
   RAISE EXCEPTION 'infinite expiration accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 INSERT INTO cloud_ai.reference_uploads
    (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at)
 VALUES ('test-ref','test-owner','test-consent',repeat('a',64),
    encode(sha256(convert_to('["test","ref"]','UTF8')),'hex'),token,expiry,expiry);
 UPDATE cloud_ai.reference_uploads SET state='writing' WHERE reference_id='test-ref';
 IF cloud_ai.finish_reference_upload('test-ref',NULL,token,48044,1000)
 OR cloud_ai.finish_reference_upload('test-ref','test-owner',NULL,48044,1000)
 OR cloud_ai.finish_reference_upload('test-ref','test-owner',token,48044,'NaN')
 OR cloud_ai.finish_reference_upload('test-ref','other-owner',token,48044,1000)
 THEN RAISE EXCEPTION 'bad finalization accepted'; END IF;
 IF NOT cloud_ai.finish_reference_upload('test-ref','test-owner',token,48044,1000)
 THEN RAISE EXCEPTION 'valid finalization rejected'; END IF;
 BEGIN
   INSERT INTO cloud_ai.jobs(job_id,account_id,idempotency_key,fingerprint,reference_id,
     reference_sha256,consent_id,cost,status,created_at,expires_at)
   VALUES (gen_random_uuid(),'test-owner','legacy-job',repeat('b',64),'legacy-ref',
     repeat('a',64),'test-consent',1,'queued',clock_timestamp(),expiry);
   RAISE EXCEPTION 'scoped consent accepted legacy reference';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   SET CONSTRAINTS ALL IMMEDIATE;
   INSERT INTO cloud_ai.jobs(job_id,account_id,idempotency_key,fingerprint,reference_id,
     reference_sha256,consent_id,cost,status,created_at,expires_at)
   VALUES (gen_random_uuid(),'test-owner','unbound-job',repeat('b',64),'test-ref',
     repeat('a',64),'test-consent',1,'queued',clock_timestamp(),expiry);
   RAISE EXCEPTION 'scoped job accepted without text';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   INSERT INTO cloud_ai.jobs(job_id,account_id,idempotency_key,fingerprint,reference_id,
     reference_sha256,consent_id,cost,status,created_at,expires_at)
   VALUES (valid_job,'test-owner','exact-scope',repeat('b',64),'test-ref',
     repeat('a',64),'test-consent',1,'queued',clock_timestamp(),expiry);
   INSERT INTO cloud_ai.job_secrets VALUES (valid_job,'test','ref');
   SET CONSTRAINTS ALL IMMEDIATE;
   RAISE SQLSTATE 'P0002';
 EXCEPTION WHEN SQLSTATE 'P0002' THEN NULL; END;
 UPDATE cloud_ai.reference_uploads SET state='retired' WHERE reference_id='test-ref';
 BEGIN
   UPDATE cloud_ai.reference_uploads SET state='deleted' WHERE reference_id='test-ref';
   RAISE EXCEPTION 'runtime acknowledged erasure';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
 BEGIN
   PERFORM cloud_ai.confirm_reference_erasure('test-ref',token);
   RAISE EXCEPTION 'runtime executed cleanup-only function';
 EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
END $$;
DO $$
DECLARE expiry timestamptz := clock_timestamp()+interval '0.5 seconds';
DECLARE token uuid := '10000000-0000-4000-8000-000000000002';
BEGIN
 INSERT INTO cloud_ai.reference_uploads
   (reference_id,account_id,consent_id,sha256,request_digest,write_id,expires_at,cleanup_at)
 VALUES ('expiring-ref','test-owner','test-expiry',repeat('b',64),repeat('b',64),token,expiry,expiry);
 UPDATE cloud_ai.reference_uploads SET state='writing' WHERE reference_id='expiring-ref';
 PERFORM pg_sleep(0.6);
 IF cloud_ai.finish_reference_upload('expiring-ref','test-owner',token,48044,1000)
 THEN RAISE EXCEPTION 'expired upload finalized'; END IF;
END $$;
SET ROLE cloud_ai_cleanup;
DO $$ BEGIN
 IF NOT cloud_ai.confirm_reference_erasure('test-ref','10000000-0000-4000-8000-000000000001')
    OR NOT cloud_ai.confirm_reference_erasure('test-ref','10000000-0000-4000-8000-000000000001')
 THEN RAISE EXCEPTION 'cleanup acknowledgement failed'; END IF;
END $$;
ROLLBACK;
