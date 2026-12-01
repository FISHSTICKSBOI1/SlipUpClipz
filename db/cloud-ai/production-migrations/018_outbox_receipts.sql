CREATE TABLE cloud_ai.outbox_receipts (
 consumer text NOT NULL,
 event_id uuid NOT NULL,
 recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (consumer,event_id),
 FOREIGN KEY (consumer,event_id) REFERENCES cloud_ai.event_subscriptions(consumer,event_id)
);
REVOKE ALL ON cloud_ai.outbox_receipts FROM PUBLIC,cloud_ai_app;
GRANT SELECT, INSERT ON cloud_ai.outbox_receipts TO cloud_ai_app;
