import { sql, type Db } from "@upm/db";

/** Anything with BullMQ's `add(name, data, { jobId })` shape. Lets tests pass a fake. */
export interface CheckQueue {
  add(name: string, data: { monitorId: string; scheduledFor: number }, opts: { jobId: string }): Promise<unknown>;
}

interface DueRow extends Record<string, unknown> {
  id: string;
  interval_seconds: number;
  next_run_at: Date;
}

/**
 * One scheduling pass. Selects due monitors with FOR UPDATE SKIP LOCKED, enqueues one job per
 * (monitor, scheduled slot), and advances next_run_at in the same transaction.
 *
 * The job id is deterministic, so if the process dies after enqueueing but before commit, the
 * next pass re-enqueues the same slot and BullMQ drops the duplicate. Several scheduler
 * instances can run at once: SKIP LOCKED gives each a disjoint set of rows.
 */
export async function schedulerTick(
  db: Db,
  queue: CheckQueue,
  now: Date = new Date(),
  batchSize = 200,
): Promise<number> {
  return db.transaction(async (tx) => {
    const due = await tx.execute<DueRow>(sql`
      SELECT id, interval_seconds, next_run_at
      FROM monitors
      WHERE is_active AND next_run_at <= ${now}
      ORDER BY next_run_at
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    `);

    for (const row of due.rows) {
      const slot = new Date(row.next_run_at).getTime();
      await queue.add("check", { monitorId: row.id, scheduledFor: slot }, { jobId: `${row.id}_${slot}` });

      // If we fell behind, skip missed slots instead of firing a burst of catch-up checks.
      const next = Math.max(slot + row.interval_seconds * 1000, now.getTime());
      await tx.execute(sql`UPDATE monitors SET next_run_at = ${new Date(next)} WHERE id = ${row.id}`);
    }
    return due.rows.length;
  });
}
