import { sql, type Db } from "@upm/db";

/**
 * Deletes log entries older than `days`, in bounded batches so one run never holds a long lock or
 * produces one giant transaction. Returns how many rows were removed. Works on a plain table and on
 * a hypertable (where dropping whole chunks would be cheaper, but a day-sized delete is fine here).
 */
export async function purgeOldLogs(db: Db, days: number, batch = 10_000): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await db.execute(sql`
      DELETE FROM log_entries WHERE ctid IN (
        SELECT ctid FROM log_entries WHERE ts < now() - make_interval(days => ${days}) LIMIT ${batch})`);
    const n = res.rowCount ?? 0;
    total += n;
    if (n < batch) return total;
  }
}
