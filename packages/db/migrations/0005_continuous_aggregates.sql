-- Rollup of check_results into 15-minute buckets so 7d/30d charts don't scan raw rows.
-- Needs TimescaleDB (hypertable) and the Toolkit (uddsketch: percentiles can't be averaged, but
-- sketches can be merged). Without both, nothing is created and the API falls back to date_bin
-- over raw rows. Created WITH NO DATA because migrations run inside a transaction; the refresh
-- policy below fills it (start_offset NULL = from the oldest row) and real-time aggregation
-- covers anything not yet materialized.
-- Continuous aggregates also need the Timescale (community) license: a host that ships
-- TimescaleDB under the Apache license only (Render Postgres, some managed services) refuses
-- them even when the Toolkit is installed, so the rollup is skipped there too. (This check was
-- added after the migration first shipped; databases that already ran it are unaffected.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb')
     AND current_setting('timescaledb.license', true) = 'timescale'
     AND EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb_toolkit') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb_toolkit;
    EXECUTE $v$
      CREATE MATERIALIZED VIEW check_stats_15m
      WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
      SELECT monitor_id,
             time_bucket(INTERVAL '15 minutes', checked_at) AS bucket,
             sum((status = 'up')::int) AS up,
             sum((status = 'down')::int) AS down,
             uddsketch(100, 0.01, CASE WHEN status = 'up' THEN response_time_ms::double precision END) AS latency
      FROM check_results
      GROUP BY monitor_id, time_bucket(INTERVAL '15 minutes', checked_at)
      WITH NO DATA
    $v$;
    PERFORM add_continuous_aggregate_policy('check_stats_15m',
      start_offset => NULL,
      end_offset => INTERVAL '15 minutes',
      schedule_interval => INTERVAL '15 minutes');
  ELSE
    RAISE NOTICE 'timescaledb (Timescale license) + toolkit not available: skipping check_stats_15m';
  END IF;
END $$;
