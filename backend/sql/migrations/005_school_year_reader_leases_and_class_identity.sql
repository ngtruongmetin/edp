CREATE TABLE IF NOT EXISTS school_year_download_readers (
  lease_id UUID PRIMARY KEY,
  school_year_id INTEGER NOT NULL REFERENCES school_years(id) ON DELETE RESTRICT,
  generation BIGINT NOT NULL CHECK (generation >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_school_year_download_readers_active
  ON school_year_download_readers (school_year_id, expires_at);
