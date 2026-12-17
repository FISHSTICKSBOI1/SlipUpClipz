CREATE TABLE cloud_ai.outbox_consumer_failures (
 consumer text NOT NULL,
 event_id uuid NOT NULL,
 attempts integer NOT NULL CHECK (attempts >= 0),
 last_error_code text CHECK (last_error_code IN ('outbox_processing_failed','database_unavailable','dependency_unavailable')),
 first_failed_at timestamptz,
 last_failed_at timestamptz,
 next_attempt_at timestamptz,
 stuck_at timestamptz,
 alerted_at timestamptz,
 reset_by text CHECK (reset_by ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$'),
 reset_at timestamptz,
 PRIMARY KEY (consumer,event_id),
 FOREIGN KEY (consumer,event_id) REFERENCES cloud_ai.event_subscriptions(consumer,event_id),
 CHECK ((reset_by IS NULL) = (reset_at IS NULL)),
 CHECK ((attempts = 0 AND last_error_code IS NULL AND first_failed_at IS NULL AND
          last_failed_at IS NULL AND next_attempt_at IS NULL AND stuck_at IS NULL)
     OR (attempts > 0 AND last_error_code IS NOT NULL AND first_failed_at IS NOT NULL AND
          last_failed_at IS NOT NULL AND first_failed_at <= last_failed_at AND
          ((next_attempt_at IS NOT NULL AND next_attempt_at > last_failed_at AND stuck_at IS NULL)
           OR (next_attempt_at IS NULL AND stuck_at IS NOT NULL AND stuck_at = last_failed_at))))
);
CREATE INDEX outbox_consumer_failures_stuck ON cloud_ai.outbox_consumer_failures(stuck_at,consumer,event_id)
 WHERE stuck_at IS NOT NULL;

REVOKE ALL ON cloud_ai.outbox_consumer_failures FROM PUBLIC,cloud_ai_app;
GRANT SELECT (consumer,event_id,attempts,last_error_code,first_failed_at,last_failed_at,next_attempt_at,
 stuck_at,alerted_at,reset_by,reset_at) ON cloud_ai.outbox_consumer_failures TO cloud_ai_app;
GRANT INSERT (consumer,event_id,attempts,last_error_code,first_failed_at,last_failed_at,next_attempt_at,
 stuck_at) ON cloud_ai.outbox_consumer_failures TO cloud_ai_app;
GRANT UPDATE (attempts,last_error_code,first_failed_at,last_failed_at,next_attempt_at,stuck_at,
 alerted_at,reset_by,reset_at) ON cloud_ai.outbox_consumer_failures TO cloud_ai_app;
