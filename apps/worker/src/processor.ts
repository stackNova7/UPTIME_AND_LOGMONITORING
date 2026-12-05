import { checkResults, eq, monitors, type Db } from "@upm/db";
import { recordOutcome, type IncidentOptions } from "./incidents.js";
import { performHttpCheck, performTcpCheck, type CheckOutcome } from "./check.js";
import { checkCertificate, type CertificateOptions } from "./cert.js";

export type Checker = (m: typeof monitors.$inferSelect) => Promise<CheckOutcome>;

/** Pushed to dashboards after each stored result. Fire-and-forget: a lost event only delays a refresh. */
export type LivePublisher = (orgId: string, event: LiveEvent) => Promise<unknown> | void;

export interface LiveEvent {
  type: "check";
  monitorId: string;
  status: string;
  responseTimeMs: number | null;
  checkedAt: string;
  state: string;
}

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
export async function processCheck(
  db: Db,
  job: CheckJobData,
  checker: Checker = defaultChecker,
  incidentOpts: IncidentOptions = {},
  publish?: LivePublisher,
  certOpts: CertificateOptions = {},
): Promise<boolean> {
  const [monitor] = await db.select().from(monitors).where(eq(monitors.id, job.monitorId));
  if (!monitor || !monitor.isActive) return false;

  const outcome = await checker(monitor);
  const inserted = await db
    .insert(checkResults)
    .values({
      monitorId: job.monitorId,
      checkedAt: new Date(job.scheduledFor),
      status: outcome.status,
      responseTimeMs: outcome.responseTimeMs,
      statusCode: outcome.statusCode,
      error: outcome.error,
    })
    .onConflictDoNothing()
    .returning({ monitorId: checkResults.monitorId });

  // Only a newly stored result feeds the incident state machine, so a re-run of the same slot
  // (retry or crash recovery) cannot count one failure twice.
  if (inserted.length) {
    await recordOutcome(db, job.monitorId, outcome, new Date(job.scheduledFor), incidentOpts);
    if (publish) {
      const [now] = await db.select({ state: monitors.state }).from(monitors).where(eq(monitors.id, job.monitorId));
      try {
        await publish(monitor.organizationId, {
          type: "check",
          monitorId: job.monitorId,
          status: outcome.status,
          responseTimeMs: outcome.responseTimeMs ?? null,
          checkedAt: new Date(job.scheduledFor).toISOString(),
          state: now?.state ?? monitor.state,
        });
      } catch (err) {
        console.error("live publish failed", err);
      }
    }
    // Certificate expiry rides along with checks, at most every few hours per monitor. It never
    // changes the check's result: a failure here is logged, and the next stale reading retries.
    try {
      await checkCertificate(db, monitor, certOpts);
    } catch (err) {
      console.error("certificate check failed", err);
    }
  }
  return true;
}
