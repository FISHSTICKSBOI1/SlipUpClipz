-- Legacy account IDs remain valid. Auth0-linked IDs are generated UUID strings.
ALTER TABLE cloud_ai.accounts ADD COLUMN auth0_subject text UNIQUE
  CHECK (auth0_subject IS NULL OR
    (length(auth0_subject) BETWEEN 1 AND 512 AND account_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'));
REVOKE UPDATE ON cloud_ai.accounts FROM cloud_ai_app;
GRANT UPDATE (balance, held, debt, spending_frozen) ON cloud_ai.accounts TO cloud_ai_app;

CREATE TABLE cloud_ai.account_deletion_requests (
  request_id uuid PRIMARY KEY,
  account_id text NOT NULL UNIQUE REFERENCES cloud_ai.accounts,
  requested_at timestamptz NOT NULL
);
REVOKE ALL ON cloud_ai.account_deletion_requests FROM PUBLIC, cloud_ai_app;
GRANT SELECT, INSERT ON cloud_ai.account_deletion_requests TO cloud_ai_app;

ALTER TABLE cloud_ai.purchase_events ADD COLUMN intake_key text UNIQUE,
  ADD COLUMN reinstates_line text,
  ADD CHECK (reinstates_line IS NULL OR (intake_key IS NOT NULL AND reinstates_line <> intake_key));
CREATE INDEX purchase_pending_reinstatement ON cloud_ai.purchase_events(reinstates_line) WHERE reinstates_line IS NOT NULL;

ALTER TABLE cloud_ai.purchase_reversals ADD COLUMN intake_reason text
  CHECK (intake_reason IN ('refund', 'chargeback', 'store_revoked'));
CREATE UNIQUE INDEX purchase_intake_reversal_key ON cloud_ai.purchase_reversals(purchase_line_id, intake_reason)
  WHERE intake_reason IS NOT NULL;
ALTER TABLE cloud_ai.reversal_applications ADD COLUMN applied_credits bigint
  CHECK (applied_credits >= clawed_back + debt_recorded);
