import { sql, type Db } from "@upm/db";

/**
 * Deletes log entries older than `days`, oldest slice first, so one run never holds a long lock or
 * becomes one giant transaction. Returns how many rows were removed.
 *
 * Slices are by time, not by row count with a ctid subquery: on a hypertable (or any partitioned
 * table) a ctid is only unique within one chunk, so `WHERE ctid IN (...)` would also delete
 * unrelated rows in other chunks that share the same ctid. A time predicate is correct everywhere.
 */
export async function purgeOldLogs(db: Db, days: number, sliceSeconds = 3600): Promise<number> {
  const cutoff = new Date(Date.now() - days * 24 * 3600_000);
  let total = 0;
  for (;;) {
    const res = await db.execute(sql`
      DELETE FROM log_entries
      WHERE ts < ${cutoff}
        AND ts < (SELECT min(ts) FROM log_entries WHERE ts < ${cutoff}) + make_interval(secs => ${sliceSeconds})`);
    // The oldest row always falls inside its own slice, so zero rows deleted means nothing is left.
    const n = res.rowCount ?? 0;
    if (n === 0) return total;
    total += n;
  }
}
