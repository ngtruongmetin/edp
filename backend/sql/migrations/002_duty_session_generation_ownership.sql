ALTER TABLE duty_sessions
  ADD COLUMN IF NOT EXISTS school_year_id INTEGER REFERENCES school_years(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS red_class_id INTEGER REFERENCES classes(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS duty_class_id INTEGER REFERENCES classes(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS generation BIGINT CHECK (generation IS NULL OR generation >= 0);

CREATE INDEX IF NOT EXISTS idx_duty_sessions_year_generation
  ON duty_sessions (school_year_id, generation, week_id, date);
