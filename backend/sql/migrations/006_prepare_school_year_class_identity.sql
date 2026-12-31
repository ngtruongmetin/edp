DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM classes WHERE school_year_id IS NULL) THEN
    RAISE EXCEPTION 'class identity migration requires complete school_year_id ownership backfill';
  END IF;
  IF EXISTS (SELECT 1 FROM classes WHERE name IS NULL OR btrim(name) = '') THEN
    RAISE EXCEPTION 'class identity migration requires non-empty class names';
  END IF;
  IF EXISTS (
    SELECT school_year_id, lower(btrim(name))
    FROM classes
    GROUP BY school_year_id, lower(btrim(name))
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'class identity migration found duplicate normalized names within a school year';
  END IF;
END $$;

UPDATE classes SET normalized_name = lower(btrim(name))
WHERE normalized_name IS DISTINCT FROM lower(btrim(name));

CREATE UNIQUE INDEX IF NOT EXISTS uq_classes_school_year_normalized_name
  ON classes (school_year_id, normalized_name);
