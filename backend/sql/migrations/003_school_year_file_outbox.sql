CREATE TABLE IF NOT EXISTS school_year_managed_files (
  file_id UUID PRIMARY KEY,
  root_key TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  owner_kind TEXT NOT NULL,
  owner_id BIGINT NOT NULL,
  school_year_id INTEGER REFERENCES school_years(id) ON DELETE RESTRICT,
  generation BIGINT NOT NULL CHECK (generation >= 0),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  byte_size BIGINT NOT NULL CHECK (byte_size >= 0),
  state TEXT NOT NULL CHECK (state IN ('ACTIVE', 'PENDING_DELETE', 'DELETED', 'UNKNOWN')),
  shared BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (root_key, relative_path),
  UNIQUE (owner_kind, owner_id, root_key, relative_path)
);

CREATE TABLE IF NOT EXISTS school_year_file_outbox (
  outbox_id UUID PRIMARY KEY,
  file_id UUID NOT NULL REFERENCES school_year_managed_files(file_id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('DELETE')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'RETRY', 'PROCESSING', 'VERIFIED', 'DEAD_LETTER')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (file_id, action)
);

CREATE INDEX IF NOT EXISTS idx_school_year_managed_files_owner ON school_year_managed_files (owner_kind, owner_id);
CREATE INDEX IF NOT EXISTS idx_school_year_managed_files_year_state ON school_year_managed_files (school_year_id, state);
CREATE INDEX IF NOT EXISTS idx_school_year_file_outbox_claim ON school_year_file_outbox (status, available_at, created_at);

CREATE OR REPLACE FUNCTION queue_school_year_managed_file_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE school_year_managed_files
  SET state = CASE WHEN shared THEN 'UNKNOWN' ELSE 'PENDING_DELETE' END
  WHERE owner_kind = TG_ARGV[0] AND owner_id = OLD.id AND state = 'ACTIVE';

  INSERT INTO school_year_file_outbox (outbox_id, file_id, action, status, attempts, available_at, created_at, updated_at)
  SELECT gen_random_uuid(), file_id, 'DELETE', 'PENDING', 0, NOW(), NOW(), NOW()
  FROM school_year_managed_files
  WHERE owner_kind = TG_ARGV[0] AND owner_id = OLD.id AND state = 'PENDING_DELETE'
  ON CONFLICT (file_id, action) DO NOTHING;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_duty_evidence_file_outbox ON duty_evidence_images;
CREATE TRIGGER trg_duty_evidence_file_outbox AFTER DELETE ON duty_evidence_images
FOR EACH ROW EXECUTE FUNCTION queue_school_year_managed_file_delete('duty_evidence_image');
DROP TRIGGER IF EXISTS trg_duty_signature_file_outbox ON duty_signatures;
CREATE TRIGGER trg_duty_signature_file_outbox AFTER DELETE ON duty_signatures
FOR EACH ROW EXECUTE FUNCTION queue_school_year_managed_file_delete('duty_signature');
DROP TRIGGER IF EXISTS trg_absence_file_outbox ON absence_evidence_files;
CREATE TRIGGER trg_absence_file_outbox AFTER DELETE ON absence_evidence_files
FOR EACH ROW EXECUTE FUNCTION queue_school_year_managed_file_delete('absence_evidence_file');
DROP TRIGGER IF EXISTS trg_support_file_outbox ON support_attachments;
CREATE TRIGGER trg_support_file_outbox AFTER DELETE ON support_attachments
FOR EACH ROW EXECUTE FUNCTION queue_school_year_managed_file_delete('support_attachment');
