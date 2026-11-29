import { checkResults, eq, monitors, type Db } from "@upm/db";
import { performHttpCheck, performTcpCheck, type CheckOutcome } from "./check.js";

export type Checker = (m: typeof monitors.$inferSelect) => Promise<CheckOutcome>;

export interface CheckJobData {
  monitorId: string;
  /** Scheduled slot, epoch ms. Becomes check_results.checked_at, which makes the insert idempotent. */
  scheduledFor: number;
}

const defaultChecker: Checker = (m) =>
  m.type === "tcp"
    ? performTcpCheck({ url: m.url, timeoutMs: m.timeoutMs })
    : performHttpCheck({
        url: m.url,
        timeoutMs: m.timeoutMs,
        expectedStatus: m.expectedStatus,
        keyword: m.keyword,
        headers: m.headers,
      });

/**
 * Runs one scheduled check and stores the result. Returns false if the monitor is gone or paused.
 * Safe to run twice for the same slot (retry, or a stalled job re-run after a crash): the second
 * insert hits the (monitor_id, checked_at) unique index and is dropped.
 */
export async function processCheck(db: Db, job: CheckJobData, checker: Checker = defaultChecker): Promise<boolean> {
  const [monitor] = await db.select().from(monitors).where(eq(monitors.id, job.monitorId));
  if (!monitor || !monitor.isActive) return false;

  const outcome = await checker(monitor);
  await db
    .insert(checkResults)
    .values({
      monitorId: job.monitorId,
      checkedAt: new Date(job.scheduledFor),
      status: outcome.status,
      responseTimeMs: outcome.responseTimeMs,
      statusCode: outcome.statusCode,
      error: outcome.error,
    })
    .onConflictDoNothing();
  return true;
}
