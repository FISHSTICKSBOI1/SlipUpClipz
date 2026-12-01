-- Run once as the administrator of the dedicated database. Set login secrets separately.
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'slipupclipz_cloud_ai' THEN
    RAISE EXCEPTION 'wrong_production_target';
  END IF;
END $$;
CREATE ROLE cloud_ai_migrator LOGIN NOINHERIT;
CREATE ROLE cloud_ai_app LOGIN NOINHERIT;
CREATE ROLE cloud_ai_gpu_controller LOGIN NOINHERIT;
REVOKE ALL ON DATABASE slipupclipz_cloud_ai FROM PUBLIC;
GRANT CONNECT ON DATABASE slipupclipz_cloud_ai TO cloud_ai_migrator, cloud_ai_app, cloud_ai_gpu_controller;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA cloud_ai AUTHORIZATION cloud_ai_migrator;
REVOKE ALL ON SCHEMA cloud_ai FROM PUBLIC;
GRANT USAGE ON SCHEMA cloud_ai TO cloud_ai_app;
COMMIT;
