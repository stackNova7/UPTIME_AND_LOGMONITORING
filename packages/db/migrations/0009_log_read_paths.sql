-- Read paths that stay fast on large log tables. Measured with 5.4 million rows over 7 days for
-- one organization (apps/api/scripts/log-load-test.ts): see the README's load test section.

-- "Warnings and errors" and "Errors only" are the level filters the dashboard offers. When those
-- levels are rare, finding the newest 100 of them by walking the time index means visiting
-- nearly every row. This index holds only warning, error and fatal rows (a few percent of a
-- typical table), so they can be found directly. Info and debug rows never enter it, which keeps
-- the cost on ingest small.
CREATE INDEX log_entries_org_level_ts_idx ON log_entries (organization_id, level, ts)
  WHERE level IN ('warn', 'error', 'fatal');

-- Log volume per 15 minutes, by organization, service and level: what the timeline draws. Counting
-- raw rows for a 7 day chart took 29 s at 5.4 million rows; this reads a few thousand rows
-- instead. Real-time aggregation (materialized_only = false) adds whatever arrived since the last
-- refresh, so the chart is never behind. Created WITH NO DATA because migrations run inside a
-- transaction; the policy fills it. Only the window the timeline shows (7 days, plus a margin) is
-- refreshed, so retention dropping old raw chunks never rewrites it. Without TimescaleDB nothing
-- is created and the API counts raw rows.
-- The hypertable check sits inside the extension check: in one condition, Postgres would resolve
-- timescaledb_information before testing whether the extension exists, and fail without it.
-- Continuous aggregates need the Timescale (community) license. Hosts that ship TimescaleDB under
-- the Apache license only (Render Postgres, some managed services) refuse them, so there the
-- rollup is skipped like on plain Postgres. (This check was added after the migration first
-- shipped; databases that already ran it are unaffected, since the rest is unchanged.)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    RAISE NOTICE 'timescaledb is not installed: skipping log_counts_15m';
  ELSIF current_setting('timescaledb.license', true) IS DISTINCT FROM 'timescale' THEN
    RAISE NOTICE 'timescaledb runs under the % license, without continuous aggregates: skipping log_counts_15m',
      current_setting('timescaledb.license', true);
  ELSIF NOT EXISTS (SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_name = 'log_entries') THEN
    RAISE NOTICE 'log_entries is not a hypertable: skipping log_counts_15m';
  ELSE
    EXECUTE $v$
      CREATE MATERIALIZED VIEW log_counts_15m
      WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
      SELECT organization_id, service, level,
             time_bucket(INTERVAL '15 minutes', ts) AS bucket,
             count(*) AS n
      FROM log_entries
      GROUP BY organization_id, service, level, time_bucket(INTERVAL '15 minutes', ts)
      WITH NO DATA
    $v$;
    PERFORM add_continuous_aggregate_policy('log_counts_15m',
      start_offset => INTERVAL '8 days',
      end_offset => INTERVAL '15 minutes',
      schedule_interval => INTERVAL '5 minutes');
  END IF;
END $$;
