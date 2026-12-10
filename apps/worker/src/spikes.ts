import {
  and,
  eq,
  isNull,
  LOG_SPIKE_WINDOW_MINUTES,
  logSpikes,
  notificationChannels,
  notificationOutbox,
  sql,
  type Db,
  type LogSpikeNotification,
  type LogSpikeSample,
} from "@upm/db";

export interface SpikeOptions {
  /** Fewer errors than this in a window is never a spike. Default 10 (LOG_SPIKE_MIN_ERRORS). */
  minErrors?: number;
  /** A spike is at least this many times the normal rate. Default 5 (LOG_SPIKE_FACTOR). */
  factor?: number;
  /** The normal rate is taken from this many minutes before the window. Default 60. */
  baselineMinutes?: number;
  /** A spike closes after the count has stayed under its threshold this long. Default 5. */
  calmMinutes?: number;
  now?: Date;
}

export interface SpikeSummary {
  opened: number;
  resolved: number;
  ongoing: number;
}

/**
 * The error count, per window, that makes a spike: at least `minErrors`, and at least `factor`
 * times the normal rate. A normal rate under one counts as one, so a service that is usually
 * quiet needs `max(minErrors, factor)` errors, not just one.
 */
export function spikeThreshold(normalPerWindow: number, minErrors: number, factor: number): number {
  return Math.max(minErrors, Math.ceil(factor * Math.max(normalPerWindow, 1)));
}

export type SpikeStep =
  | { action: "none" }
  | { action: "open"; threshold: number }
  | { action: "still spiking" }
  | { action: "calming" }
  | { action: "resolve" };

/**
 * What one detector run does for one service, given its error count in the last window. Pure,
 * so the rules are easy to test:
 *
 * - no open spike: open one when the count reaches the threshold from the normal rate;
 * - open spike, count at or over the threshold it opened with: it goes on (calm or not);
 * - open spike, count under it: it is calming, and closes once it has been calm `calmMinutes`.
 *
 * An open spike keeps the threshold it opened with: the hour before is measured again every run,
 * and while a spike lasts its own errors push that "normal" rate up.
 */
export function spikeStep(
  count: number,
  normalPerWindow: number,
  open: { threshold: number; calmSince: Date | null } | null,
  now: Date,
  opts: Required<Pick<SpikeOptions, "minErrors" | "factor" | "calmMinutes">>,
): SpikeStep {
  if (!open) {
    const threshold = spikeThreshold(normalPerWindow, opts.minErrors, opts.factor);
    return count >= threshold ? { action: "open", threshold } : { action: "none" };
  }
  if (count >= open.threshold) return { action: "still spiking" };
  if (open.calmSince && now.getTime() - open.calmSince.getTime() >= opts.calmMinutes * 60_000) return { action: "resolve" };
  return { action: "calming" };
}

interface Row extends Record<string, unknown> {
  organization_id: string;
  service: string;
  current: string;
  before: string;
  open_id: string | null;
  started_at: Date | null;
  threshold: number | null;
  errors_at_start: number | null;
  peak_errors: number | null;
  baseline_per_window: number | null;
  calm_since: Date | null;
  samples: LogSpikeSample[] | null;
}

/**
 * One detector run: counts each service's error and fatal entries in the last window and the hour
 * before it, opens, updates and closes spikes, and queues their alerts. Runs every minute on the
 * scheduler role. Safe to run on several schedulers at once: the unique index on open spikes lets
 * only one open a given spike, and closing it is a conditional update only one wins, so each
 * alert is queued once.
 */
export async function detectLogSpikes(db: Db, opts: SpikeOptions = {}): Promise<SpikeSummary> {
  const now = opts.now ?? new Date();
  const minErrors = opts.minErrors ?? 10;
  const factor = opts.factor ?? 5;
  const calmMinutes = opts.calmMinutes ?? 5;
  const baselineMinutes = opts.baselineMinutes ?? 60;
  const windowMs = LOG_SPIKE_WINDOW_MINUTES * 60_000;
  const windowStart = new Date(now.getTime() - windowMs);
  const baselineStart = new Date(windowStart.getTime() - baselineMinutes * 60_000);
  const windowsInBaseline = baselineMinutes / LOG_SPIKE_WINDOW_MINUTES;

  // `level IN ('error', 'fatal')` matches the partial index of migration 0011 exactly, so this
  // reads only the error rows of the last hour. Open spikes join in even when their service has
  // gone quiet, so they can close.
  const { rows } = await db.execute<Row>(sql`
    WITH counts AS (
      SELECT organization_id, service,
             count(*) FILTER (WHERE ts >= ${windowStart}) AS current,
             count(*) FILTER (WHERE ts < ${windowStart}) AS before
      FROM log_entries
      WHERE level IN ('error', 'fatal') AND ts >= ${baselineStart} AND ts < ${now}
      GROUP BY organization_id, service
    ),
    open AS (SELECT * FROM log_spikes WHERE resolved_at IS NULL)
    SELECT coalesce(c.organization_id, o.organization_id) AS organization_id,
           coalesce(c.service, o.service) AS service,
           coalesce(c.current, 0) AS current, coalesce(c.before, 0) AS before,
           o.id AS open_id, o.started_at, o.threshold, o.errors_at_start, o.peak_errors,
           o.baseline_per_window, o.calm_since, o.samples
    FROM counts c FULL JOIN open o ON o.organization_id = c.organization_id AND o.service = c.service`);

  const summary: SpikeSummary = { opened: 0, resolved: 0, ongoing: 0 };
  for (const r of rows) {
    const count = Number(r.current);
    const normal = Number(r.before) / windowsInBaseline;
    const open = r.open_id ? { threshold: r.threshold!, calmSince: r.calm_since ? new Date(r.calm_since) : null } : null;
    const step = spikeStep(count, normal, open, now, { minErrors, factor, calmMinutes });

    switch (step.action) {
      case "none":
        break;
      case "open":
        if (await openSpike(db, r, count, normal, step.threshold, windowStart, now)) summary.opened++;
        break;
      case "still spiking":
        summary.ongoing++;
        await db
          .update(logSpikes)
          .set({ peakErrors: sql`greatest(${logSpikes.peakErrors}, ${count})`, calmSince: null })
          .where(and(eq(logSpikes.id, r.open_id!), isNull(logSpikes.resolvedAt)));
        break;
      case "calming":
        summary.ongoing++;
        if (!open!.calmSince) {
          await db.update(logSpikes).set({ calmSince: now }).where(and(eq(logSpikes.id, r.open_id!), isNull(logSpikes.resolvedAt)));
        }
        break;
      case "resolve":
        if (await resolveSpike(db, r, now)) summary.resolved++;
        break;
    }
  }
  return summary;
}

async function queueAlerts(tx: Pick<Db, "select" | "insert">, organizationId: string, payload: LogSpikeNotification) {
  const channels = await tx
    .select({ id: notificationChannels.id })
    .from(notificationChannels)
    .where(and(eq(notificationChannels.organizationId, organizationId), eq(notificationChannels.isActive, true)));
  if (channels.length) {
    await tx
      .insert(notificationOutbox)
      .values(channels.map((c) => ({ logSpikeId: payload.spike.id, channelId: c.id, kind: payload.kind, payload })));
  }
}

async function openSpike(db: Db, r: Row, count: number, normal: number, threshold: number, windowStart: Date, now: Date): Promise<boolean> {
  // The most frequent messages, with numbers folded together so "order 104523" and
  // "order 104524" count as one message.
  const { rows: samples } = await db.execute<{ message: string; count: string }>(sql`
    SELECT left(regexp_replace(message, '[0-9]+', '#', 'g'), 200) AS message, count(*) AS count
    FROM log_entries
    WHERE organization_id = ${r.organization_id} AND service = ${r.service}
      AND level IN ('error', 'fatal') AND ts >= ${windowStart} AND ts < ${now}
    GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 3`);
  const top = samples.map((s) => ({ message: s.message, count: Number(s.count) }));

  return db.transaction(async (tx) => {
    const [spike] = await tx
      .insert(logSpikes)
      .values({
        organizationId: r.organization_id,
        service: r.service,
        startedAt: now,
        baselinePerWindow: normal,
        threshold,
        errorsAtStart: count,
        peakErrors: count,
        samples: top,
      })
      .onConflictDoNothing({ target: [logSpikes.organizationId, logSpikes.service], where: sql`resolved_at IS NULL` })
      .returning();
    if (!spike) return false; // another scheduler opened it a moment ago
    await queueAlerts(tx, r.organization_id, {
      kind: "log_spike",
      service: r.service,
      spike: {
        id: spike.id,
        startedAt: now.toISOString(),
        resolvedAt: null,
        windowMinutes: LOG_SPIKE_WINDOW_MINUTES,
        errors: count,
        peakErrors: count,
        normalPerWindow: normal,
        samples: top,
      },
    });
    return true;
  });
}

async function resolveSpike(db: Db, r: Row, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [spike] = await tx
      .update(logSpikes)
      .set({ resolvedAt: now })
      .where(and(eq(logSpikes.id, r.open_id!), isNull(logSpikes.resolvedAt)))
      .returning();
    if (!spike) return false;
    await queueAlerts(tx, spike.organizationId, {
      kind: "log_spike_resolved",
      service: spike.service,
      spike: {
        id: spike.id,
        startedAt: spike.startedAt.toISOString(),
        resolvedAt: now.toISOString(),
        windowMinutes: LOG_SPIKE_WINDOW_MINUTES,
        errors: spike.errorsAtStart,
        peakErrors: spike.peakErrors,
        normalPerWindow: spike.baselinePerWindow,
        samples: spike.samples,
      },
    });
    return true;
  });
}
