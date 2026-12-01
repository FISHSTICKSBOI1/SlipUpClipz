-- Forward-only local foundation. Run atomically as cloud_ai_migrator.
-- Defaults are additive: remove both global and schema-specific blanket grants.
ALTER DEFAULT PRIVILEGES FOR ROLE cloud_ai_migrator REVOKE ALL ON TABLES FROM cloud_ai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cloud_ai_migrator IN SCHEMA cloud_ai REVOKE ALL ON TABLES FROM cloud_ai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cloud_ai_migrator REVOKE ALL ON SEQUENCES FROM cloud_ai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cloud_ai_migrator IN SCHEMA cloud_ai REVOKE ALL ON SEQUENCES FROM cloud_ai_app;

CREATE TABLE cloud_ai.accounts (
 account_id text PRIMARY KEY CHECK (account_id ~ '^[A-Za-z0-9_-]{1,100}$'),
 balance bigint NOT NULL DEFAULT 0 CHECK (balance BETWEEN 0 AND 9007199254740991),
 held bigint NOT NULL DEFAULT 0 CHECK (held BETWEEN 0 AND balance),
 debt bigint NOT NULL DEFAULT 0 CHECK (debt BETWEEN 0 AND 9007199254740991),
 spending_frozen boolean NOT NULL DEFAULT false
);
CREATE TABLE cloud_ai.cloud_capacity (
 id integer PRIMARY KEY CHECK (id=1),
 max_active_global integer NOT NULL CHECK (max_active_global > 0),
 max_active_per_account integer NOT NULL CHECK (max_active_per_account > 0),
 max_jobs_per_minute integer NOT NULL CHECK (max_jobs_per_minute > 0)
);
INSERT INTO cloud_ai.cloud_capacity VALUES (1,4,1,5);
CREATE TABLE cloud_ai.media_references (
 reference_id text PRIMARY KEY CHECK (reference_id ~ '^[A-Za-z0-9_-]{1,100}$'),
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
 byte_length integer NOT NULL CHECK (byte_length BETWEEN 500 AND 1048576),
 duration_ms double precision NOT NULL CHECK (duration_ms BETWEEN 800 AND 7000),
 immutable_version text NOT NULL CHECK (length(immutable_version)>0),
 expires_at timestamptz NOT NULL,
 claimed_job_id uuid UNIQUE,
 UNIQUE(reference_id,account_id,sha256)
);
CREATE TABLE cloud_ai.consents (
 consent_id text PRIMARY KEY CHECK (consent_id ~ '^[A-Za-z0-9_-]{1,100}$'),
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 reference_sha256 text NOT NULL CHECK (reference_sha256 ~ '^[a-f0-9]{64}$'),
 scope text NOT NULL CHECK (scope='voice-cloning'),
 status text NOT NULL CHECK (status IN ('verified','revoked')),
 evidence_id text NOT NULL CHECK (length(evidence_id)>0),
 expires_at timestamptz NOT NULL,
 UNIQUE(consent_id,account_id,reference_sha256)
);
CREATE TABLE cloud_ai.consent_audit (
 audit_id uuid PRIMARY KEY,
 consent_id text NOT NULL REFERENCES cloud_ai.consents,
 action text NOT NULL CHECK (action IN ('verified','revoked')),
 evidence_id text NOT NULL CHECK (length(evidence_id)>0),
 recorded_at timestamptz NOT NULL
);
CREATE TABLE cloud_ai.jobs (
 job_id uuid PRIMARY KEY,
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{1,100}$'),
 fingerprint text NOT NULL CHECK (fingerprint ~ '^[a-f0-9]{64}$'),
 reference_id text NOT NULL UNIQUE,
 reference_sha256 text NOT NULL,
 consent_id text NOT NULL,
 cost bigint NOT NULL CHECK (cost BETWEEN 1 AND 9007199254740991),
 status text NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
 error text CHECK (error ~ '^[a-z_]{1,64}$'),
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 run_until timestamptz, finished_at timestamptz, output_expires_at timestamptz,
 reference_pending boolean NOT NULL DEFAULT false,
 output_pending boolean NOT NULL DEFAULT false,
 provider_state text NOT NULL DEFAULT 'not_started' CHECK (provider_state IN ('not_started','occupied','released')),
 write_state text NOT NULL DEFAULT 'none' CHECK (write_state IN ('none','pending','closed')),
 UNIQUE(account_id,idempotency_key),
 UNIQUE(job_id,account_id),
 UNIQUE(job_id,reference_id),
 FOREIGN KEY(reference_id,account_id,reference_sha256) REFERENCES cloud_ai.media_references(reference_id,account_id,sha256),
 FOREIGN KEY(consent_id,account_id,reference_sha256) REFERENCES cloud_ai.consents(consent_id,account_id,reference_sha256),
 CHECK (expires_at>created_at),
 CHECK ((status IN ('queued','running')) = (finished_at IS NULL)),
 CHECK (status<>'running' OR (run_until IS NOT NULL AND provider_state<>'not_started')),
 CHECK (status<>'queued' OR (provider_state='not_started' AND write_state='none')),
 CHECK (status<>'succeeded' OR (write_state='closed' AND provider_state='released' AND output_expires_at IS NOT NULL)),
 CHECK (write_state='none' OR provider_state='released')
);
ALTER TABLE cloud_ai.media_references ADD FOREIGN KEY (claimed_job_id,reference_id) REFERENCES cloud_ai.jobs(job_id,reference_id);
CREATE INDEX jobs_account_created ON cloud_ai.jobs(account_id,created_at);
CREATE INDEX jobs_due ON cloud_ai.jobs(expires_at,job_id) WHERE status IN ('queued','running');
CREATE INDEX jobs_outputs ON cloud_ai.jobs(output_expires_at) WHERE status='succeeded';
CREATE TABLE cloud_ai.job_secrets (
 job_id uuid PRIMARY KEY REFERENCES cloud_ai.jobs,
 prompt text NOT NULL CHECK (length(prompt) BETWEEN 1 AND 500),
 ref_text text NOT NULL CHECK (length(ref_text) BETWEEN 1 AND 300)
);
CREATE TABLE cloud_ai.job_executions (
 job_id uuid PRIMARY KEY REFERENCES cloud_ai.jobs,
 execution_id uuid NOT NULL UNIQUE CHECK (execution_id<>job_id),
 state text NOT NULL CHECK (state IN ('occupied','released')),
 worker_id uuid NOT NULL, lease_until timestamptz NOT NULL,
 dispatch_started_at timestamptz, completed_at timestamptz,
 submit_state text NOT NULL DEFAULT 'not_submitted' CHECK (submit_state IN ('not_submitted','submit_uncertain','submit_acknowledged')),
 last_discover_disposition text CHECK (last_discover_disposition IN ('absent_fenced','in_progress','terminal','unknown')),
 completion_evidence jsonb,
 CHECK ((dispatch_started_at IS NULL AND submit_state='not_submitted') OR (dispatch_started_at IS NOT NULL AND submit_state<>'not_submitted')),
 CHECK ((state='released')=(completed_at IS NOT NULL)),
 CHECK (state<>'released' OR completion_evidence IS NOT NULL),
 UNIQUE(job_id,execution_id)
);
CREATE INDEX occupied_executions ON cloud_ai.job_executions(job_id) WHERE state='occupied';
CREATE TABLE cloud_ai.job_writes (
 job_id uuid PRIMARY KEY REFERENCES cloud_ai.jobs,
 execution_id uuid NOT NULL,
 write_id uuid NOT NULL UNIQUE CHECK (write_id<>job_id AND write_id<>execution_id),
 state text NOT NULL CHECK (state IN ('pending','closed')),
 object_key text NOT NULL UNIQUE,
 FOREIGN KEY(job_id,execution_id) REFERENCES cloud_ai.job_executions(job_id,execution_id),
 CHECK (object_key='tmp/outputs/' || job_id::text || '/' || write_id::text)
);
CREATE TABLE cloud_ai.account_submissions (
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 job_id uuid PRIMARY KEY REFERENCES cloud_ai.jobs,
 submitted_at timestamptz NOT NULL
);
CREATE INDEX submissions_recent ON cloud_ai.account_submissions(account_id,submitted_at);
CREATE TABLE cloud_ai.catalog_skus (
 vendor text NOT NULL CHECK (vendor IN ('stripe','microsoft-store')),
 environment text NOT NULL CHECK (environment IN ('test','sandbox','live')),
 application_id text NOT NULL,
 vendor_product_id text NOT NULL,
 currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
 amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
 credits bigint NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
 active boolean NOT NULL DEFAULT false,
 PRIMARY KEY(vendor,environment,application_id,vendor_product_id)
);
CREATE TABLE cloud_ai.purchase_events (
 purchase_event_id uuid PRIMARY KEY,
 vendor text NOT NULL, environment text NOT NULL, application_id text NOT NULL,
 purchase_line_id text NOT NULL CHECK (length(purchase_line_id) BETWEEN 1 AND 200),
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 vendor_product_id text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),
 currency text NOT NULL, amount_minor bigint NOT NULL CHECK (amount_minor>=0),
 credits bigint NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
 created_at timestamptz NOT NULL,
 UNIQUE(vendor,environment,application_id,purchase_line_id),
 FOREIGN KEY(vendor,environment,application_id,vendor_product_id) REFERENCES cloud_ai.catalog_skus
);
CREATE TABLE cloud_ai.purchase_deliveries (
 vendor text NOT NULL, environment text NOT NULL, application_id text NOT NULL,
 vendor_event_id text NOT NULL,
 purchase_event_id uuid NOT NULL REFERENCES cloud_ai.purchase_events,
 PRIMARY KEY(vendor,environment,application_id,vendor_event_id)
);
CREATE TABLE cloud_ai.purchase_reversals (
 reversal_id uuid PRIMARY KEY,
 vendor text NOT NULL CHECK (vendor IN ('stripe','microsoft-store')),
 environment text NOT NULL CHECK (environment IN ('test','sandbox','live')),
 application_id text NOT NULL, vendor_reversal_id text NOT NULL,
 purchase_line_id text NOT NULL,
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 credits bigint NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
 created_at timestamptz NOT NULL,
 UNIQUE(vendor,environment,application_id,vendor_reversal_id)
);
-- Separate immutable application allows reversals received before the purchase.
CREATE TABLE cloud_ai.reversal_applications (
 reversal_id uuid PRIMARY KEY REFERENCES cloud_ai.purchase_reversals,
 purchase_event_id uuid NOT NULL REFERENCES cloud_ai.purchase_events,
 clawed_back bigint NOT NULL CHECK (clawed_back>=0),
 debt_recorded bigint NOT NULL CHECK (debt_recorded>=0),
 applied_at timestamptz NOT NULL
);
CREATE TABLE cloud_ai.store_fulfillments (
 fulfillment_id uuid PRIMARY KEY, tracking_id uuid NOT NULL UNIQUE,
 account_id text NOT NULL REFERENCES cloud_ai.accounts,
 environment text NOT NULL CHECK (environment IN ('test','sandbox','live')),
 application_id text NOT NULL, store_product_id text NOT NULL, store_item_id text NOT NULL,
 quantity integer NOT NULL CHECK (quantity>0),
 quantity_ordinal integer NOT NULL DEFAULT 1 CHECK (quantity_ordinal=1),
 status text NOT NULL CHECK (status IN ('intent','acknowledged','granted')),
 purchase_event_id uuid REFERENCES cloud_ai.purchase_events,
 verified_receipt jsonb NOT NULL,
 UNIQUE(environment,application_id,store_item_id,quantity_ordinal),
 CHECK ((status='granted')=(purchase_event_id IS NOT NULL))
);
CREATE TABLE cloud_ai.ledger_entries (
 entry_id text PRIMARY KEY, account_id text NOT NULL REFERENCES cloud_ai.accounts,
 job_id uuid, purchase_event_id uuid REFERENCES cloud_ai.purchase_events,
 reversal_id uuid REFERENCES cloud_ai.purchase_reversals,
 kind text NOT NULL CHECK (kind IN ('purchase','reserve','capture','release','reversal','debt_recognized')),
 credits bigint NOT NULL CHECK (credits BETWEEN 1 AND 9007199254740991),
 created_at timestamptz NOT NULL,
 FOREIGN KEY(job_id,account_id) REFERENCES cloud_ai.jobs(job_id,account_id),
 CHECK ((kind IN ('reserve','capture','release') AND job_id IS NOT NULL AND purchase_event_id IS NULL AND reversal_id IS NULL)
 OR (kind='purchase' AND job_id IS NULL AND purchase_event_id IS NOT NULL AND reversal_id IS NULL)
 OR (kind IN ('reversal','debt_recognized') AND job_id IS NULL AND purchase_event_id IS NOT NULL AND reversal_id IS NOT NULL)),
 CHECK (kind NOT IN ('capture','release') OR entry_id='settle:' || job_id::text),
 UNIQUE(job_id,kind), UNIQUE(reversal_id,kind)
);
CREATE UNIQUE INDEX ledger_one_settlement_per_job ON cloud_ai.ledger_entries(job_id) WHERE kind IN ('capture','release');
CREATE UNIQUE INDEX ledger_one_purchase ON cloud_ai.ledger_entries(purchase_event_id) WHERE kind='purchase';
CREATE TABLE cloud_ai.outbox (
 outbox_id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES cloud_ai.jobs,
 kind text NOT NULL CHECK (kind IN ('dispatch','reconcile','cleanup_reference','cleanup_output')),
 available_at timestamptz NOT NULL, locked_by uuid, locked_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
 completed boolean NOT NULL DEFAULT false,
 last_error text CHECK (last_error ~ '^[a-z_]{1,64}$'),
 UNIQUE(job_id,kind), CHECK ((locked_by IS NULL)=(locked_until IS NULL))
);
CREATE INDEX outbox_due ON cloud_ai.outbox(available_at) WHERE NOT completed;
CREATE TABLE cloud_ai.scheduler_leases (
 name text PRIMARY KEY, locked_by uuid, locked_until timestamptz, last_completed_at timestamptz,
 CHECK ((locked_by IS NULL)=(locked_until IS NULL))
);
INSERT INTO cloud_ai.scheduler_leases(name) VALUES ('reconcile_due_jobs');

REVOKE ALL ON ALL TABLES IN SCHEMA cloud_ai FROM PUBLIC, cloud_ai_app;
GRANT SELECT ON cloud_ai.accounts, cloud_ai.cloud_capacity, cloud_ai.media_references, cloud_ai.consents,
 cloud_ai.consent_audit, cloud_ai.jobs, cloud_ai.job_secrets, cloud_ai.job_executions, cloud_ai.job_writes,
 cloud_ai.account_submissions, cloud_ai.catalog_skus, cloud_ai.purchase_events, cloud_ai.purchase_deliveries,
 cloud_ai.purchase_reversals, cloud_ai.reversal_applications, cloud_ai.store_fulfillments,
 cloud_ai.ledger_entries, cloud_ai.outbox, cloud_ai.scheduler_leases TO cloud_ai_app;
GRANT INSERT, UPDATE ON cloud_ai.accounts, cloud_ai.jobs, cloud_ai.job_executions, cloud_ai.job_writes,
 cloud_ai.outbox, cloud_ai.store_fulfillments TO cloud_ai_app;
GRANT INSERT ON cloud_ai.job_secrets, cloud_ai.account_submissions, cloud_ai.purchase_events,
 cloud_ai.purchase_deliveries, cloud_ai.purchase_reversals, cloud_ai.reversal_applications, cloud_ai.ledger_entries TO cloud_ai_app;
GRANT DELETE ON cloud_ai.job_secrets, cloud_ai.account_submissions TO cloud_ai_app;
GRANT UPDATE (claimed_job_id) ON cloud_ai.media_references TO cloud_ai_app;
GRANT UPDATE ON cloud_ai.scheduler_leases TO cloud_ai_app;
-- Runtime has no consent, SKU, capacity, reference-enrollment, or migration writes.
-- Row locking normally requires UPDATE privileges. These fixed, non-mutating
-- routines permit locking without granting the runtime consent/capacity writes.
CREATE FUNCTION cloud_ai.lock_capacity() RETURNS void LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog AS $$ BEGIN PERFORM id FROM cloud_ai.cloud_capacity WHERE id=1 FOR UPDATE; END $$;
CREATE FUNCTION cloud_ai.lock_consent(target text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog AS $$ BEGIN PERFORM consent_id FROM cloud_ai.consents WHERE consent_id=target FOR SHARE; END $$;
REVOKE ALL ON FUNCTION cloud_ai.lock_capacity(), cloud_ai.lock_consent(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.lock_capacity(), cloud_ai.lock_consent(text) TO cloud_ai_app;
CREATE FUNCTION cloud_ai.audit_consent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog AS $$
 BEGIN
   IF TG_OP='UPDATE' AND (NEW.consent_id<>OLD.consent_id OR NEW.account_id<>OLD.account_id
     OR NEW.reference_sha256<>OLD.reference_sha256 OR NEW.scope<>OLD.scope
     OR NEW.evidence_id<>OLD.evidence_id OR NEW.expires_at<>OLD.expires_at
     OR (OLD.status='revoked' AND NEW.status<>'revoked')) THEN
     RAISE EXCEPTION 'consent_immutable' USING ERRCODE='23514';
   END IF;
   INSERT INTO cloud_ai.consent_audit(audit_id,consent_id,action,evidence_id,recorded_at)
     VALUES(pg_catalog.gen_random_uuid(),NEW.consent_id,NEW.status,NEW.evidence_id,CURRENT_TIMESTAMP);
   RETURN NEW;
 END $$;
REVOKE ALL ON FUNCTION cloud_ai.audit_consent() FROM PUBLIC;
CREATE TRIGGER consent_audit AFTER INSERT OR UPDATE ON cloud_ai.consents
 FOR EACH ROW EXECUTE FUNCTION cloud_ai.audit_consent();
