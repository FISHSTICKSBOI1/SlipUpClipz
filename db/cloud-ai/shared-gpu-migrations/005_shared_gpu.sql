-- Opt-in local rehearsal, pending hosted role and migration review.
CREATE TABLE cloud_ai.shared_gpu (
    singleton boolean PRIMARY KEY CHECK (singleton),
    state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object')
);
INSERT INTO cloud_ai.shared_gpu VALUES (true, '{"spent":{},"lease":null,"disabled":false}');
REVOKE ALL ON cloud_ai.shared_gpu FROM PUBLIC, cloud_ai_app;
GRANT SELECT, UPDATE (state) ON cloud_ai.shared_gpu TO cloud_ai_app;
