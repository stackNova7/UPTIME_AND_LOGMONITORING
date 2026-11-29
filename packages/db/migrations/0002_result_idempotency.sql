-- check_results.checked_at now holds the scheduled slot time, so (monitor_id, checked_at)
-- identifies one scheduled check. A retried or re-run job inserts with ON CONFLICT DO NOTHING
-- and cannot produce a duplicate row. Unique indexes on a hypertable must include the time column.
DROP INDEX IF EXISTS check_results_monitor_time_idx;
CREATE UNIQUE INDEX check_results_monitor_slot_uq ON check_results (monitor_id, checked_at DESC);
