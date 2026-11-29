import { checkResults, eq, monitors, type Db } from "@upm/db";
import { performHttpCheck, type CheckOutcome } from "./check.js";

export type Checker = (m: typeof monitors.$inferSelect) => Promise<CheckOutcome>;

const httpChecker: Checker = (m) =>
  performHttpCheck({
    url: m.url,
    timeoutMs: m.timeoutMs,
    expectedStatus: m.expectedStatus,
    keyword: m.keyword,
    headers: m.headers,
  });

/** Runs one check for a monitor and stores the result. Returns false if the monitor is gone or paused. */
export async function processCheck(
  db: Db,
  monitorId: string,
  checker: Checker = httpChecker,
): Promise<boolean> {
  const [monitor] = await db.select().from(monitors).where(eq(monitors.id, monitorId));
  if (!monitor || !monitor.isActive) return false;

  const checkedAt = new Date();
  const outcome = await checker(monitor);
  await db.insert(checkResults).values({
    monitorId,
    checkedAt,
    status: outcome.status,
    responseTimeMs: outcome.responseTimeMs,
    statusCode: outcome.statusCode,
    error: outcome.error,
  });
  return true;
}
