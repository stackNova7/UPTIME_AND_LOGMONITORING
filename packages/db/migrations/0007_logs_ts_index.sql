-- The retention job finds the oldest log row with min(ts). TimescaleDB already created a ts index
-- when it made the hypertable; a plain table needs one.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE tablename = 'log_entries' AND indexdef LIKE '%USING btree (ts%'
  ) THEN
    CREATE INDEX log_entries_ts_idx ON log_entries (ts);
  END IF;
END $$;
