CREATE TABLE IF NOT EXISTS school_year_lifecycle (
  singleton_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
  state TEXT NOT NULL DEFAULT 'UNINITIALIZED'
    CHECK (state IN ('UNINITIALIZED', 'DRAFT', 'ACTIVE', 'CLOSING', 'RESETTING', 'READY_FOR_SEED', 'INITIALIZING')),
  active_school_year_id INTEGER REFERENCES school_years(id) ON DELETE RESTRICT,
  generation BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
  maintenance BOOLEAN NOT NULL DEFAULT TRUE,
  phase TEXT CHECK (phase IS NULL OR phase IN ('ANNOUNCED_SYNC_WINDOW', 'CUTOFF')),
  window_id UUID,
  cutoff_at TIMESTAMPTZ,
  revision BIGINT NOT NULL DEFAULT 0 CHECK (revision >= 0),
  current_operation_id UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((state = 'ACTIVE' AND active_school_year_id IS NOT NULL) OR state <> 'ACTIVE')
);

INSERT INTO school_year_lifecycle (singleton_id)
VALUES (1)
ON CONFLICT (singleton_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS school_year_lifecycle_operations (
  operation_id UUID PRIMARY KEY,
  target_school_year_id INTEGER REFERENCES school_years(id) ON DELETE RESTRICT,
  generation BIGINT NOT NULL CHECK (generation >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('RESET', 'SEED')),
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'BLOCKED', 'RETRYABLE_FAILURE', 'COMPLETE')),
  phase TEXT NOT NULL,
  cursor JSONB NOT NULL DEFAULT '{}'::jsonb,
  sanitized_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS school_year_generation_operations (
  generation BIGINT NOT NULL CHECK (generation >= 0),
  operation_id UUID NOT NULL,
  school_year_id INTEGER NOT NULL REFERENCES school_years(id) ON DELETE RESTRICT,
  payload_hash TEXT NOT NULL,
  response_json JSONB,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (generation, operation_id)
);
