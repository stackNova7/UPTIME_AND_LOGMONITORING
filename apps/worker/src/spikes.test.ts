import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";
import {
  createDb,
  eq,
  logSpikes,
  notificationChannels,
  notificationOutbox,
  organizations,
  runMigrations,
  sql,
  type LogSpikeNotification,
} from "@upm/db";
import { detectLogSpikes, spikeStep, spikeThreshold } from "./spikes.js";
import { formatMessage } from "./notify.js";

const MIN = 60_000;

describe("spike rules", () => {
  it("needs at least the minimum, and at least the factor times a normal rate of one or more", () => {
    expect(spikeThreshold(0, 10, 5)).toBe(10); // usually quiet: the minimum decides
    expect(spikeThreshold(0.4, 10, 5)).toBe(10);
    expect(spikeThreshold(3, 10, 5)).toBe(15); // usually noisy: the factor decides
    expect(spikeThreshold(2.1, 10, 5)).toBe(11);
  });

  it("opens, carries on, calms and closes only after the calm period", () => {
    const t = new Date("2026-06-01T12:00:00Z");
    const o = { minErrors: 10, factor: 5, calmMinutes: 5 };
    expect(spikeStep(9, 0, null, t, o)).toEqual({ action: "none" });
    expect(spikeStep(10, 0, null, t, o)).toEqual({ action: "open", threshold: 10 });
    expect(spikeStep(12, 50, { threshold: 10, calmSince: null }, t, o)).toEqual({ action: "still spiking" });
    expect(spikeStep(3, 0, { threshold: 10, calmSince: null }, t, o)).toEqual({ action: "calming" });
    expect(spikeStep(3, 0, { threshold: 10, calmSince: new Date(t.getTime() - 4 * MIN) }, t, o)).toEqual({ action: "calming" });
    expect(spikeStep(3, 0, { threshold: 10, calmSince: new Date(t.getTime() - 5 * MIN) }, t, o)).toEqual({ action: "resolve" });
  });

  it("words the alerts with counts, the usual rate and the top messages", () => {
    const base: LogSpikeNotification = {
      kind: "log_spike",
      service: "checkout",
      spike: {
        id: "s",
        startedAt: "2026-06-01T12:00:00.000Z",
        resolvedAt: null,
        windowMinutes: 5,
        errors: 48,
        peakErrors: 48,
        normalPerWindow: 2.2,
        samples: [{ message: "payment failed: card_declined for order #", count: 30 }],
      },
    };
    const opened = formatMessage(base);
    expect(opened.subject).toBe("[ERRORS] checkout: 48 errors in 5 min (about 2 normally)");
    expect(opened.text).toContain("30× payment failed: card_declined for order #");
    const quiet = formatMessage({ ...base, spike: { ...base.spike, normalPerWindow: 0.1 } });
    expect(quiet.subject).toContain("almost none normally");
    const resolved = formatMessage({
      ...base,
      kind: "log_spike_resolved",
      spike: { ...base.spike, resolvedAt: "2026-06-01T12:25:00.000Z", peakErrors: 90 },
    });
    expect(resolved.subject).toBe("[ERRORS CALM] checkout is back to its normal error rate");
    expect(resolved.text).toContain("lasted 25 min, peaking at 90 errors in 5 min");
  });
});

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("spike detection (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  const orgs: string[] = [];
  // Each test works at its own point in time, hours apart, so their windows never overlap.
  let slot = 0;
  const nextT0 = () => new Date(Date.parse("2026-06-01T00:00:00Z") + ++slot * 6 * 3600_000);

  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterEach(async () => {
    for (const id of orgs.splice(0)) await db.delete(organizations).where(eq(organizations.id, id));
  });
  afterAll(() => pool.end());

  async function org(withChannels = true) {
    const [o] = await db.insert(organizations).values({ name: "s", slug: `spike-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }).returning();
    orgs.push(o!.id);
    if (withChannels) {
      await db.insert(notificationChannels).values([
        { organizationId: o!.id, type: "slack", name: "slack", config: { url: "https://hooks.slack.test/x" } },
        { organizationId: o!.id, type: "webhook", name: "hook", config: { url: "https://hook.test/y" } },
      ]);
    }
    return o!.id;
  }

  /** `n` entries for a service, spread evenly over [from, to). */
  async function logs(orgId: string, service: string, n: number, from: Date, to: Date, message = "boom", level = "error") {
    if (n <= 0) return;
    const step = (to.getTime() - from.getTime()) / n / 1000;
    await db.execute(sql`
      INSERT INTO log_entries (organization_id, ts, service, level, message)
      SELECT ${orgId}, ${from}::timestamptz + make_interval(secs => (g - 1) * ${step}::float8), ${service}, ${level}, ${message} || ' ' || g
      FROM generate_series(1, ${n}::int) g`);
  }
  const at = (t0: Date, minutes: number) => new Date(t0.getTime() + minutes * MIN);
  const spikesOf = (orgId: string) => db.select().from(logSpikes).where(eq(logSpikes.organizationId, orgId));
  const alertsOf = async (orgId: string) => {
    const ids = (await spikesOf(orgId)).map((s) => s.id);
    if (!ids.length) return [];
    const rows = await db.select().from(notificationOutbox);
    return rows.filter((r) => r.logSpikeId && ids.includes(r.logSpikeId)).map((r) => r.payload as LogSpikeNotification);
  };

  it("opens one spike with an alert per channel and the most frequent messages", async () => {
    const t0 = nextT0();
    const o = await org();
    await logs(o, "checkout", 24, at(t0, -65), at(t0, -5)); // 2 per 5 minutes in the hour before
    await logs(o, "checkout", 30, at(t0, -5), t0, "payment failed: card_declined for order 10452");
    await logs(o, "checkout", 5, at(t0, -5), t0, "timeout calling bank after 5000ms");
    await logs(o, "checkout", 40, at(t0, -5), t0, "GET /cart 200", "info"); // not errors: ignored

    expect(await detectLogSpikes(db, { now: t0 })).toMatchObject({ opened: 1 });
    const [s] = await spikesOf(o);
    expect(s).toMatchObject({ service: "checkout", errorsAtStart: 35, peakErrors: 35, threshold: 10, resolvedAt: null });
    expect(s!.baselinePerWindow).toBe(2);
    const alerts = await alertsOf(o);
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ kind: "log_spike", service: "checkout", spike: { errors: 35, normalPerWindow: 2, windowMinutes: 5 } });
    // Numbers are folded together, so thirty different order ids count as one message.
    expect(alerts[0]!.spike.samples[0]).toEqual({ message: "payment failed: card_declined for order # #", count: 30 });
    expect(alerts[0]!.spike.samples[1]).toEqual({ message: "timeout calling bank after #ms #", count: 5 });
  });

  it("stays quiet for a steady error rate and for a quiet service under the minimum", async () => {
    const t0 = nextT0();
    const o = await org();
    await logs(o, "noisy", 13 * 20, at(t0, -65), t0); // always about 20 per window
    await logs(o, "quiet", 9, at(t0, -5), t0); // nothing before, 9 now: under the minimum of 10
    expect((await detectLogSpikes(db, { now: t0 })).opened).toBe(0);
    expect(await spikesOf(o)).toEqual([]);
    await logs(o, "quiet", 1, at(t0, -1), t0); // the tenth error
    expect((await detectLogSpikes(db, { now: t0 })).opened).toBe(1);
  });

  it("stays open while it lasts, comes back without a new alert, and closes after 5 calm minutes", async () => {
    const t0 = nextT0();
    const o = await org();
    await logs(o, "api", 20, at(t0, -5), t0);
    await detectLogSpikes(db, { now: t0 }); // opens
    await logs(o, "api", 60, at(t0, 0), at(t0, 3));
    // The window [t0-2, t0+3) holds 8 of the first 20 errors and all 60 new ones.
    await detectLogSpikes(db, { now: at(t0, 3) }); // still spiking, a higher peak
    expect((await spikesOf(o))[0]).toMatchObject({ peakErrors: 68, calmSince: null });

    await detectLogSpikes(db, { now: at(t0, 9) }); // the last 5 minutes were quiet: calming
    expect((await spikesOf(o))[0]!.calmSince).toEqual(at(t0, 9));
    await logs(o, "api", 15, at(t0, 9), at(t0, 10)); // errors come back over the threshold
    await detectLogSpikes(db, { now: at(t0, 10) });
    expect((await spikesOf(o))[0]).toMatchObject({ calmSince: null, resolvedAt: null });

    await detectLogSpikes(db, { now: at(t0, 16) }); // calm again
    await detectLogSpikes(db, { now: at(t0, 19) }); // only 3 calm minutes
    expect((await spikesOf(o))[0]!.resolvedAt).toBeNull();
    expect((await detectLogSpikes(db, { now: at(t0, 21) })).resolved).toBe(1); // 5 calm minutes
    expect((await spikesOf(o))[0]!.resolvedAt).toEqual(at(t0, 21));

    const alerts = await alertsOf(o);
    expect(alerts.map((a) => a.kind).sort()).toEqual(["log_spike", "log_spike", "log_spike_resolved", "log_spike_resolved"]);
    expect(alerts.find((a) => a.kind === "log_spike_resolved")!.spike).toMatchObject({ peakErrors: 68, errors: 20 });
  });

  it("opens a spike once when two detectors run at the same moment", async () => {
    const t0 = nextT0();
    const o = await org();
    await logs(o, "web", 25, at(t0, -5), t0);
    const [a, b] = await Promise.all([detectLogSpikes(db, { now: t0 }), detectLogSpikes(db, { now: t0 })]);
    expect(a.opened + b.opened).toBe(1);
    expect(await spikesOf(o)).toHaveLength(1);
    expect(await alertsOf(o)).toHaveLength(2);
  });

  it("records a spike for an organization without channels, and alerts nobody else", async () => {
    const t0 = nextT0();
    const lonely = await org(false);
    const other = await org();
    await logs(lonely, "jobs", 50, at(t0, -5), t0);
    await detectLogSpikes(db, { now: t0 });
    expect(await spikesOf(lonely)).toHaveLength(1);
    expect(await alertsOf(lonely)).toEqual([]);
    expect(await spikesOf(other)).toEqual([]);
  });

  it("keeps spike alerts tied to their spike", async () => {
    const o = await org();
    const [channel] = await db.select().from(notificationChannels).where(eq(notificationChannels.organizationId, o));
    await expect(
      db.execute(sql`INSERT INTO notification_outbox (channel_id, kind, payload) VALUES (${channel!.id}, 'log_spike', '{}'::jsonb)`),
    ).rejects.toThrow();
  });
});
