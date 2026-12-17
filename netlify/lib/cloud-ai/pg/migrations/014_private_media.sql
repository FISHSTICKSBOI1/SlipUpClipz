-- Upload and output lifecycles remain in reference_uploads and job_writes.
CREATE TABLE cloud_ai.private_media_objects (
    object_key text PRIMARY KEY,
    account_id text NOT NULL REFERENCES cloud_ai.accounts,
    write_id uuid NOT NULL UNIQUE,
    fence_id uuid,
    expires_at timestamptz,
    sha256 text CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    ciphertext bytea CHECK (octet_length(ciphertext) BETWEEN 28 AND 1048604),
    CHECK (ciphertext IS NOT NULL OR fence_id IS NOT NULL),
    CHECK ((ciphertext IS NULL) = (sha256 IS NULL) AND (ciphertext IS NULL) = (expires_at IS NULL))
);
REVOKE ALL ON cloud_ai.private_media_objects FROM PUBLIC, cloud_ai_app;
GRANT SELECT, INSERT ON cloud_ai.private_media_objects TO cloud_ai_app;
GRANT UPDATE (fence_id, expires_at, sha256, ciphertext) ON cloud_ai.private_media_objects TO cloud_ai_app;

-- Only the database-backed fence can acknowledge erasure through this grant.
CREATE FUNCTION cloud_ai.confirm_db_reference_erasure(target text, write_token uuid) RETURNS boolean
 LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM cloud_ai.private_media_objects m JOIN cloud_ai.reference_uploads u
      ON m.account_id=u.account_id AND m.write_id=u.write_id
    WHERE u.reference_id=target AND u.write_id=write_token
      AND m.object_key='tmp/references/' || target AND m.fence_id IS NOT NULL AND m.ciphertext IS NULL
  ) THEN RETURN false; END IF;
  RETURN cloud_ai.confirm_reference_erasure(target, write_token);
END $$;
REVOKE ALL ON FUNCTION cloud_ai.confirm_db_reference_erasure(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cloud_ai.confirm_db_reference_erasure(text,uuid) TO cloud_ai_app;
