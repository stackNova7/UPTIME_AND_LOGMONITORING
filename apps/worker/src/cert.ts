import {
  and,
  eq,
  monitors,
  notificationChannels,
  notificationOutbox,
  sql,
  type CertificateNotification,
  type Db,
} from "@upm/db";
import { probeCertificate, type CertificateInfo } from "./check.js";

export interface CertificateOptions {
  /** First warning when this many days or fewer are left. Default 14 (CERT_WARN_DAYS). */
  warnDays?: number;
  /** Second, last warning when this many days or fewer are left. Default 3. */
  finalDays?: number;
  /** How long a certificate reading stays fresh. Default 6 hours: certificates rarely change. */
  recheckMs?: number;
  probe?: (url: string, timeoutMs: number) => Promise<CertificateInfo | null>;
  now?: Date;
}

export type CertificateResult = "skipped" | "unreadable" | "fine" | "already alerted" | "alerted";

const DAY = 24 * 3600_000;

/**
 * Reads an https:// monitor's certificate when the last reading is stale, stores its expiry, and
 * queues a "cert_expiring" alert when it enters the warning window and again in its last days.
 *
 * Each stage is sent once per certificate: cert_alerted_expiry and cert_alerted_level record the
 * last one, and the conditional UPDATE below lets only one worker claim it. A renewed certificate
 * has a new expiry, so it starts over. Several workers may handle checks of one monitor at once,
 * so claiming the reading (cert_checked_at) is also a conditional UPDATE.
 */
export async function checkCertificate(
  db: Db,
  monitor: typeof monitors.$inferSelect,
  opts: CertificateOptions = {},
): Promise<CertificateResult> {
  const warnDays = opts.warnDays ?? 14;
  const finalDays = Math.min(opts.finalDays ?? 3, warnDays);
  const recheckMs = opts.recheckMs ?? 6 * 3600_000;
  const now = opts.now ?? new Date();
  if (monitor.type !== "http" || !monitor.url.startsWith("https://")) return "skipped";

  const staleBefore = new Date(now.getTime() - recheckMs);
  const claimed = await db
    .update(monitors)
    .set({ certCheckedAt: now })
    .where(and(eq(monitors.id, monitor.id), sql`(${monitors.certCheckedAt} IS NULL OR ${monitors.certCheckedAt} < ${staleBefore})`))
    .returning({ id: monitors.id });
  if (!claimed.length) return "skipped";

  const info = await (opts.probe ?? probeCertificate)(monitor.url, Math.min(monitor.timeoutMs, 10_000));
  if (!info) return "unreadable";
  await db.update(monitors).set({ certExpiresAt: info.expiresAt }).where(eq(monitors.id, monitor.id));

  const daysLeft = Math.floor((info.expiresAt.getTime() - now.getTime()) / DAY);
  const level = daysLeft <= finalDays ? finalDays : daysLeft <= warnDays ? warnDays : null;
  if (level === null) return "fine";

  return db.transaction(async (tx) => {
    const [m] = await tx
      .update(monitors)
      .set({ certAlertedExpiry: info.expiresAt, certAlertedLevel: level })
      .where(
        and(
          eq(monitors.id, monitor.id),
          sql`(${monitors.certAlertedExpiry} IS DISTINCT FROM ${info.expiresAt} OR ${monitors.certAlertedLevel} IS NULL OR ${monitors.certAlertedLevel} > ${level})`,
        ),
      )
      .returning({ organizationId: monitors.organizationId, name: monitors.name, url: monitors.url });
    if (!m) return "already alerted";

    const channels = await tx
      .select({ id: notificationChannels.id })
      .from(notificationChannels)
      .where(and(eq(notificationChannels.organizationId, m.organizationId), eq(notificationChannels.isActive, true)));
    const payload: CertificateNotification = {
      kind: "cert_expiring",
      monitor: { id: monitor.id, name: m.name, url: m.url },
      certificate: { expiresAt: info.expiresAt.toISOString(), daysLeft, subject: info.subject, issuer: info.issuer },
    };
    if (channels.length) {
      await tx
        .insert(notificationOutbox)
        .values(channels.map((c) => ({ monitorId: monitor.id, channelId: c.id, kind: payload.kind, payload })));
    }
    return "alerted";
  });
}
