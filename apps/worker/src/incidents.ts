import {
  and,
  eq,
  incidents,
  isNull,
  monitors,
  notificationChannels,
  notificationOutbox,
  type Db,
  type IncidentNotification,
} from "@upm/db";

export interface IncidentOptions {
  /** Minimum time between "still down" reminders for one incident. Default 1 hour. */
  cooldownMs?: number;
  /** Reminders sent after the opening notice. Default 3, so a long outage is capped. */
  maxReminders?: number;
}

export interface Transition {
  /** "opened" or "resolved" when the monitor changed state; undefined otherwise. */
  change?: "opened" | "resolved";
  /** True if a "still down" reminder was queued. */
  reminder: boolean;
}

/**
 * Applies one check outcome to the monitor's state machine.
 *
 * - up -> down after `failure_threshold` consecutive failures (one failure never opens an incident)
 * - down -> up after `recovery_threshold` consecutive successes; a failure in between restarts the count
 * - while down, a reminder is queued at most once per cooldown, up to maxReminders per incident
 *
 * The monitor row is locked FOR UPDATE, so concurrent results for one monitor are applied one at a
 * time. Notifications are written to the outbox in the same transaction as the state change.
 */
export async function recordOutcome(
  db: Db,
  monitorId: string,
  outcome: { status: "up" | "down"; error: string | null },
  at: Date,
  opts: IncidentOptions = {},
): Promise<Transition> {
  const cooldownMs = opts.cooldownMs ?? 60 * 60 * 1000;
  const maxReminders = opts.maxReminders ?? 3;

  return db.transaction(async (tx) => {
    const [m] = await tx.select().from(monitors).where(eq(monitors.id, monitorId)).for("update");
    if (!m) return { reminder: false };

    const result: Transition = { reminder: false };
    const failures = outcome.status === "down" ? m.consecutiveFailures + 1 : 0;
    const successes = outcome.status === "up" ? m.consecutiveSuccesses + 1 : 0;
    let state = m.state;

    const queue = async (
      incident: typeof incidents.$inferSelect,
      kind: IncidentNotification["kind"],
      reminderNumber?: number,
    ) => {
      const channels = await tx
        .select()
        .from(notificationChannels)
        .where(and(eq(notificationChannels.organizationId, m.organizationId), eq(notificationChannels.isActive, true)));
      const payload: IncidentNotification = {
        kind,
        monitor: { id: m.id, name: m.name, url: m.url },
        incident: {
          id: incident.id,
          startedAt: incident.startedAt.toISOString(),
          resolvedAt: incident.resolvedAt?.toISOString() ?? null,
          cause: incident.cause,
        },
        ...(reminderNumber ? { reminderNumber } : {}),
      };
      if (channels.length) {
        await tx
          .insert(notificationOutbox)
          .values(channels.map((c) => ({ incidentId: incident.id, channelId: c.id, kind, payload })));
      }
    };

    if (m.state === "up" && outcome.status === "down" && failures >= m.failureThreshold) {
      state = "down";
      const [incident] = await tx
        .insert(incidents)
        .values({
          monitorId: m.id,
          startedAt: at,
          cause: outcome.error,
          notificationCount: 1,
          lastNotifiedAt: at,
        })
        .returning();
      await queue(incident!, "opened");
      result.change = "opened";
    } else if (m.state === "down" && outcome.status === "up" && successes >= m.recoveryThreshold) {
      state = "up";
      const [incident] = await tx
        .update(incidents)
        .set({ resolvedAt: at })
        .where(and(eq(incidents.monitorId, m.id), isNull(incidents.resolvedAt)))
        .returning();
      if (incident) await queue(incident, "resolved");
      result.change = "resolved";
    } else if (m.state === "down" && outcome.status === "down") {
      const [open] = await tx
        .select()
        .from(incidents)
        .where(and(eq(incidents.monitorId, m.id), isNull(incidents.resolvedAt)))
        .for("update");
      const sinceLast = open?.lastNotifiedAt ? at.getTime() - open.lastNotifiedAt.getTime() : Infinity;
      if (open && open.notificationCount - 1 < maxReminders && sinceLast >= cooldownMs) {
        const [updated] = await tx
          .update(incidents)
          .set({ notificationCount: open.notificationCount + 1, lastNotifiedAt: at })
          .where(eq(incidents.id, open.id))
          .returning();
        await queue(updated!, "reminder", updated!.notificationCount - 1);
        result.reminder = true;
      }
    }

    await tx
      .update(monitors)
      .set({ state, consecutiveFailures: failures, consecutiveSuccesses: successes })
      .where(eq(monitors.id, m.id));
    return result;
  });
}
