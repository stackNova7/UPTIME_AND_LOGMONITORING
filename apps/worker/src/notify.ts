import {
  and,
  eq,
  lte,
  notificationChannels,
  notificationOutbox,
  type Db,
  type LogSpikeNotification,
  type NotificationPayload,
} from "@upm/db";

export type Channel = typeof notificationChannels.$inferSelect;
export type Sender = (channel: Channel, payload: NotificationPayload) => Promise<void>;

const MAX_ATTEMPTS = 5;

function duration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  return `${h} h ${mins % 60} min`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "about 3 normally", or "almost none normally" when the usual rate rounds to zero. */
function normally(perWindow: number): string {
  return perWindow < 0.5 ? "almost none normally" : `about ${Math.round(perWindow)} normally`;
}

function formatSpike(p: LogSpikeNotification): { subject: string; text: string } {
  const { service, spike } = p;
  const window = `${spike.windowMinutes} min`;
  if (p.kind === "log_spike_resolved") {
    const lasted = duration(new Date(spike.resolvedAt ?? Date.now()).getTime() - new Date(spike.startedAt).getTime());
    return {
      subject: `[ERRORS CALM] ${service} is back to its normal error rate`,
      text: `${service} is back to its normal error rate.\nThe spike lasted ${lasted}, peaking at ${spike.peakErrors} errors in ${window} (${normally(spike.normalPerWindow)}).\nStarted: ${spike.startedAt}`,
    };
  }
  const samples = spike.samples.length
    ? `\nMost frequent:\n${spike.samples.map((s) => `  ${s.count}× ${s.message}`).join("\n")}`
    : "";
  return {
    subject: `[ERRORS] ${service}: ${spike.errors} errors in ${window} (${normally(spike.normalPerWindow)})`,
    text: `${service} is logging far more errors than usual: ${spike.errors} in the last ${window}, ${normally(spike.normalPerWindow)}.${samples}\nStarted: ${spike.startedAt}`,
  };
}

// A type guard, because comparing `kind` twice does not narrow away a type with two kinds.
const isSpike = (p: NotificationPayload): p is LogSpikeNotification => p.kind === "log_spike" || p.kind === "log_spike_resolved";

export function formatMessage(p: NotificationPayload): { subject: string; text: string } {
  if (isSpike(p)) return formatSpike(p);
  const { monitor } = p;
  if (p.kind === "cert_expiring") {
    const { expiresAt, daysLeft, issuer } = p.certificate;
    const when = new Date(expiresAt).toISOString().slice(0, 10);
    const details = `URL: ${monitor.url}\nExpires: ${when}${issuer ? `\nIssued by: ${issuer}` : ""}\nRenew it before then, or visitors will see a security warning and the check will fail.`;
    if (daysLeft < 0) {
      return {
        subject: `[CERT EXPIRED] ${monitor.name}`,
        text: `The HTTPS certificate for ${monitor.name} expired ${plural(-daysLeft, "day")} ago.\n${details}`,
      };
    }
    return {
      subject: `[CERT] ${monitor.name} certificate expires in ${plural(daysLeft, "day")}`,
      text: `The HTTPS certificate for ${monitor.name} expires in ${plural(daysLeft, "day")}.\n${details}`,
    };
  }
  const { incident } = p;
  const started = new Date(incident.startedAt);
  const cause = incident.cause ?? "unknown";
  switch (p.kind) {
    case "opened":
      return {
        subject: `[DOWN] ${monitor.name}`,
        text: `${monitor.name} is down.\nURL: ${monitor.url}\nCause: ${cause}\nSince: ${started.toISOString()}`,
      };
    case "reminder": {
      const ongoing = duration(Date.now() - started.getTime());
      return {
        subject: `[STILL DOWN] ${monitor.name}`,
        text: `${monitor.name} is still down (reminder ${p.reminderNumber ?? 1}).\nURL: ${monitor.url}\nCause: ${cause}\nDown since: ${started.toISOString()} (${ongoing})`,
      };
    }
    case "resolved": {
      const end = incident.resolvedAt ? new Date(incident.resolvedAt) : new Date();
      return {
        subject: `[RECOVERED] ${monitor.name}`,
        text: `${monitor.name} is back up.\nURL: ${monitor.url}\nDowntime: ${duration(end.getTime() - started.getTime())}\nStarted: ${started.toISOString()}`,
      };
    }
  }
}

async function post(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<void> {
  const res = await fetchImpl(url, { ...init, method: "POST", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
}

/** Senders for each channel type. Email uses Resend and needs RESEND_API_KEY and RESEND_FROM. */
export function createSender(fetchImpl: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env): Sender {
  return async (channel, payload) => {
    const { subject, text } = formatMessage(payload);
    switch (channel.type) {
      case "slack":
        return post(fetchImpl, channel.config.url!, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: `*${subject}*\n${text}` }),
        });
      case "webhook":
        return post(fetchImpl, channel.config.url!, {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      case "email": {
        if (!env.RESEND_API_KEY || !env.RESEND_FROM) throw new Error("email not configured: set RESEND_API_KEY and RESEND_FROM");
        return post(fetchImpl, "https://api.resend.com/emails", {
          headers: { "content-type": "application/json", authorization: `Bearer ${env.RESEND_API_KEY}` },
          body: JSON.stringify({ from: env.RESEND_FROM, to: [channel.config.to], subject, text }),
        });
      }
    }
  };
}

export interface DispatchSummary {
  sent: number;
  retrying: number;
  failed: number;
}

/**
 * Sends due outbox rows. Rows are claimed with FOR UPDATE SKIP LOCKED, so several workers can
 * dispatch at once without double-sending. A failed send is retried with exponential backoff and
 * marked failed after MAX_ATTEMPTS.
 */
export async function dispatchPending(
  db: Db,
  send: Sender,
  now: Date = new Date(),
  batchSize = 25,
): Promise<DispatchSummary> {
  const summary: DispatchSummary = { sent: 0, retrying: 0, failed: 0 };
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ row: notificationOutbox, channel: notificationChannels })
      .from(notificationOutbox)
      .innerJoin(notificationChannels, eq(notificationChannels.id, notificationOutbox.channelId))
      .where(and(eq(notificationOutbox.status, "pending"), lte(notificationOutbox.nextAttemptAt, now)))
      .orderBy(notificationOutbox.nextAttemptAt)
      .limit(batchSize)
      .for("update", { of: notificationOutbox, skipLocked: true });

    for (const { row, channel } of rows) {
      try {
        await send(channel, row.payload);
        await tx
          .update(notificationOutbox)
          .set({ status: "sent", sentAt: now, attempts: row.attempts + 1, lastError: null })
          .where(eq(notificationOutbox.id, row.id));
        summary.sent++;
      } catch (err) {
        const attempts = row.attempts + 1;
        const message = (err as Error).message.slice(0, 500);
        if (attempts >= MAX_ATTEMPTS) {
          await tx
            .update(notificationOutbox)
            .set({ status: "failed", attempts, lastError: message })
            .where(eq(notificationOutbox.id, row.id));
          summary.failed++;
        } else {
          const delayMs = 15_000 * 2 ** (attempts - 1);
          await tx
            .update(notificationOutbox)
            .set({ attempts, lastError: message, nextAttemptAt: new Date(now.getTime() + delayMs) })
            .where(eq(notificationOutbox.id, row.id));
          summary.retrying++;
        }
      }
    }
  });
  return summary;
}
