import { sql, type Db } from "@upm/db";

export interface PurgeResult {
  /** Whole day-chunks dropped (TimescaleDB only). */
  droppedChunks: number;
  /** Rows removed by DELETE: everything on a plain table, the partial edge chunk on a hypertable. */
  deletedRows: number;
}

async function isHypertable(db: Db): Promise<boolean> {
  const { rows } = await db.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS ok`);
  if (!rows[0]?.ok) return false;
  const ht = await db.execute<{ ok: boolean }>(sql`
    SELECT EXISTS (SELECT 1 FROM timescaledb_information.hypertables WHERE hypertable_name = 'log_entries') AS ok`);
  return !!ht.rows[0]?.ok;
}

/**
 * Removes log entries older than `days`.
 *
 * On a TimescaleDB hypertable, chunks that lie entirely before the cutoff are dropped first. That
 * is a metadata operation: no row-by-row delete, no table bloat, no vacuum debt, which matters
 * once a day of logs is millions of rows. What is left is the one chunk straddling the cutoff.
 *
 * Remaining rows go through a batched DELETE, oldest slice first, so one run never holds a long
 * lock or becomes one giant transaction. Slices are by time, not by row count with a ctid
 * subquery: on a hypertable (or any partitioned table) a ctid is only unique within one chunk, so
 * `WHERE ctid IN (...)` would also delete unrelated rows in other chunks that share the same ctid.
 */
export async function purgeOldLogs(db: Db, days: number, sliceSeconds = 3600): Promise<PurgeResult> {
  const cutoff = new Date(Date.now() - days * 24 * 3600_000);
  let droppedChunks = 0;
  if (await isHypertable(db)) {
    const { rows } = await db.execute(sql`SELECT drop_chunks('log_entries', older_than => ${cutoff}::timestamptz)`);
    droppedChunks = rows.length;
    // The timeline rollup (migration 0009) keeps its own chunks; its counts go with the logs.
    const rollup = await db.execute<{ ok: boolean }>(sql`SELECT to_regclass('log_counts_15m') IS NOT NULL AS ok`);
    if (rollup.rows[0]?.ok) await db.execute(sql`SELECT drop_chunks('log_counts_15m', older_than => ${cutoff}::timestamptz)`);
  }
  let deletedRows = 0;
  for (;;) {
    const res = await db.execute(sql`
      DELETE FROM log_entries
      WHERE ts < ${cutoff}
        AND ts < (SELECT min(ts) FROM log_entries WHERE ts < ${cutoff}) + make_interval(secs => ${sliceSeconds})`);
    // The oldest row always falls inside its own slice, so zero rows deleted means nothing is left.
    const n = res.rowCount ?? 0;
    if (n === 0) return { droppedChunks, deletedRows };
    deletedRows += n;
  }
}
