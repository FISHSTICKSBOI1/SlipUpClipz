ALTER TABLE cloud_ai.purchase_reversals
  ADD COLUMN refund_cumulative_credits bigint
    CHECK (refund_cumulative_credits IS NULL OR
      (refund_cumulative_credits BETWEEN credits AND 9007199254740991 AND intake_reason IS NULL)),
  ADD COLUMN stripe_dispute_id text
    CHECK (stripe_dispute_id IS NULL OR (vendor = 'stripe' AND intake_reason IS NOT DISTINCT FROM 'chargeback'
      AND length(stripe_dispute_id) <= 189 AND stripe_dispute_id ~ '^[A-Za-z0-9_-]+$'));

-- Keep the old occurrence-time ordering for pending rows from before this migration.
CREATE SEQUENCE cloud_ai.purchase_reversal_arrival;
ALTER TABLE cloud_ai.purchase_reversals ADD COLUMN arrival_order bigint;
ALTER TABLE cloud_ai.purchase_reversals ALTER COLUMN arrival_order
  SET DEFAULT nextval('cloud_ai.purchase_reversal_arrival'::regclass);
GRANT USAGE ON SEQUENCE cloud_ai.purchase_reversal_arrival TO cloud_ai_app;

CREATE UNIQUE INDEX purchase_cumulative_refund_key
  ON cloud_ai.purchase_reversals (purchase_line_id, refund_cumulative_credits)
  WHERE refund_cumulative_credits IS NOT NULL;
CREATE INDEX reversal_applications_purchase ON cloud_ai.reversal_applications (purchase_event_id);

ALTER TABLE cloud_ai.reversal_applications ADD COLUMN capped boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT capped OR applied_credits IS NOT NULL);
UPDATE cloud_ai.reversal_applications a SET capped = true
  FROM cloud_ai.purchase_reversals r
  WHERE r.reversal_id = a.reversal_id AND a.applied_credits < r.credits;
