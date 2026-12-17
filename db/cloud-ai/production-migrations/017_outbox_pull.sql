ALTER TABLE cloud_ai.account_events ADD COLUMN occurred_at timestamptz;
UPDATE cloud_ai.account_events e SET occurred_at=COALESCE(
 CASE e.kind
  WHEN 'credits.granted' THEN (SELECT l.created_at FROM cloud_ai.ledger_entries l
    WHERE l.purchase_event_id=e.subject_id AND l.kind='purchase')
  WHEN 'credits.reversed' THEN (SELECT a.applied_at FROM cloud_ai.reversal_applications a WHERE a.reversal_id=e.subject_id)
  WHEN 'data.deleted' THEN (SELECT d.completed_at FROM cloud_ai.account_deletion_requests d WHERE d.request_id=e.subject_id)
  ELSE (SELECT l.created_at FROM cloud_ai.ledger_entries l WHERE l.entry_id='settle:' || e.subject_id::text)
 END, statement_timestamp());
ALTER TABLE cloud_ai.account_events ALTER COLUMN occurred_at SET NOT NULL;

CREATE TABLE cloud_ai.event_subscriptions (
 consumer text NOT NULL CHECK (consumer='entitlements'),
 event_id uuid NOT NULL REFERENCES cloud_ai.account_events,
 stream_position bigint GENERATED ALWAYS AS IDENTITY,
 acknowledged_at timestamptz,
 PRIMARY KEY (consumer,event_id),
 UNIQUE (stream_position)
);
CREATE INDEX event_subscriptions_pending ON cloud_ai.event_subscriptions(consumer,stream_position)
 WHERE acknowledged_at IS NULL;

-- Replay legacy unacknowledged credits, including dead letters, with their original event IDs.
INSERT INTO cloud_ai.event_subscriptions(consumer,event_id,acknowledged_at)
 SELECT 'entitlements',e.event_id,d.delivered_at FROM cloud_ai.account_events e
 LEFT JOIN cloud_ai.event_deliveries d ON d.event_id=e.event_id AND d.consumer='04'
 WHERE e.kind IN ('credits.granted','credits.reversed') ORDER BY e.occurred_at,e.event_id;

REVOKE ALL ON cloud_ai.event_deliveries FROM PUBLIC,cloud_ai_app;
REVOKE ALL ON cloud_ai.event_subscriptions FROM PUBLIC,cloud_ai_app;
GRANT SELECT ON cloud_ai.event_subscriptions TO cloud_ai_app;
GRANT INSERT (consumer,event_id) ON cloud_ai.event_subscriptions TO cloud_ai_app;
GRANT UPDATE (acknowledged_at) ON cloud_ai.event_subscriptions TO cloud_ai_app;

ALTER TABLE cloud_ai.account_deletion_requests ADD COLUMN overdue_alerted_at timestamptz;
GRANT UPDATE (overdue_alerted_at) ON cloud_ai.account_deletion_requests TO cloud_ai_app;
CREATE INDEX deletion_requests_unalerted ON cloud_ai.account_deletion_requests(requested_at,request_id)
 WHERE completed_at IS NULL AND overdue_alerted_at IS NULL;
