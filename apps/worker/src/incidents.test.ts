import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDb,
  eq,
  incidents,
  monitors,
  notificationChannels,
  notificationOutbox,
  organizations,
  runMigrations,
} from "@upm/db";
import { recordOutcome } from "./incidents.js";
import { createSender, dispatchPending, formatMessage, type Sender } from "./notify.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

const UP = { status: "up", error: null } as const;
const DOWN = { status: "down", error: "timeout" } as const;
const MIN = 60_000;

d("incident state machine and notifications (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  let orgId: string;
  let monitorId: string;
  const t0 = Date.parse("2026-01-01T00:00:00Z");

  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterAll(() => pool.end());

  beforeEach(async () => {
    await db.delete(organizations); // cascades to everything
    const [org] = await db.insert(organizations).values({ name: "t", slug: `t-${Date.now()}` }).returning();
    orgId = org!.id;
    const [m] = await db.insert(monitors).values({ organizationId: orgId, name: "site", url: "https://example.com" }).returning();
    monitorId = m!.id;
    await db.insert(notificationChannels).values([
      { organizationId: orgId, type: "slack", name: "slack", config: { url: "https://hooks.slack.test/x" } },
      { organizationId: orgId, type: "webhook", name: "hook", config: { url: "https://hook.test/y" } },
    ]);
  });

  const feed = async (seq: ("U" | "D")[], startMin = 0, stepMin = 1) => {
    for (const [i, s] of seq.entries()) {
      await recordOutcome(db, monitorId, s === "U" ? UP : DOWN, new Date(t0 + (startMin + i * stepMin) * MIN));
    }
  };
  const allIncidents = () => db.select().from(incidents).where(eq(incidents.monitorId, monitorId));
  const outbox = () => db.select().from(notificationOutbox);

  it("a single failure does not open an incident", async () => {
    await feed(["D"]);
    expect(await allIncidents()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  it("opens an incident after N consecutive failures, once", async () => {
    await feed(["D", "D"]);
    expect(await allIncidents()).toHaveLength(0);
    await feed(["D"], 2);
    const [inc] = await allIncidents();
    expect(inc).toMatchObject({ cause: "timeout", resolvedAt: null });
    expect(inc!.startedAt.getTime()).toBe(t0 + 2 * MIN);
    // One "opened" per channel (2 channels).
    expect((await outbox()).map((o) => o.kind)).toEqual(["opened", "opened"]);
  });

  it("flapping below the threshold produces zero incidents", async () => {
    // Fail, fail, succeed, repeated: never 3 in a row.
    await feed(Array.from({ length: 60 }, (_, i) => (i % 3 === 2 ? "U" : "D")));
    expect(await allIncidents()).toHaveLength(0);
    expect(await outbox()).toHaveLength(0);
  });

  it("recovery needs M consecutive successes; a failure in between restarts the count", async () => {
    await feed(["D", "D", "D"]); // down
    await feed(["U", "D", "U"], 3); // success, failure resets, success: still down
    expect((await allIncidents())[0]!.resolvedAt).toBeNull();
    await feed(["U"], 6); // second consecutive success: recovered
    const [inc] = await allIncidents();
    expect(inc!.resolvedAt!.getTime()).toBe(t0 + 6 * MIN);
    expect((await outbox()).filter((o) => o.kind === "resolved")).toHaveLength(2);
  });

  it("a simulated six-hour outage gives one incident, capped notifications and one recovery", async () => {
    await feed(Array.from({ length: 360 }, () => "D")); // a failed check every minute for 6 hours
    await feed(["U", "U"], 360);

    const incs = await allIncidents();
    expect(incs).toHaveLength(1);
    expect(incs[0]!.resolvedAt).not.toBeNull();

    const kinds = (await outbox()).map((o) => o.kind);
    const perChannel = (k: string) => kinds.filter((x) => x === k).length / 2;
    expect(perChannel("opened")).toBe(1);
    expect(perChannel("reminder")).toBe(3); // capped, not one per minute
    expect(perChannel("resolved")).toBe(1);
    expect(kinds).toHaveLength(10); // 5 messages x 2 channels, instead of hundreds
  });

  it("concurrent results for one monitor are applied one at a time", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => recordOutcome(db, monitorId, DOWN, new Date(t0 + i * MIN))),
    );
    expect(await allIncidents()).toHaveLength(1); // the partial unique index would also reject a second open one
    const [m] = await db.select().from(monitors).where(eq(monitors.id, monitorId));
    expect(m).toMatchObject({ state: "down", consecutiveFailures: 12 });
  });

  it("starts a fresh incident if the monitor goes down again later", async () => {
    await feed(["D", "D", "D", "U", "U"]);
    await feed(["D", "D", "D"], 10);
    const incs = await allIncidents();
    expect(incs).toHaveLength(2);
    expect(incs.filter((i) => i.resolvedAt === null)).toHaveLength(1);
  });

  describe("dispatch", () => {
    const failing: Sender = async () => {
      throw new Error("HTTP 500");
    };

    it("sends each outbox row once and records it", async () => {
      await feed(["D", "D", "D"]);
      const seen: string[] = [];
      const ok: Sender = async (c, p) => void seen.push(`${c.type}:${p.kind}`);
      expect(await dispatchPending(db, ok)).toEqual({ sent: 2, retrying: 0, failed: 0 });
      expect(seen.sort()).toEqual(["slack:opened", "webhook:opened"]);
      expect(await dispatchPending(db, ok)).toEqual({ sent: 0, retrying: 0, failed: 0 });
    });

    it("retries with backoff, then marks failed after 5 attempts", async () => {
      await feed(["D", "D", "D"]);
      let now = new Date();
      const first = await dispatchPending(db, failing, now);
      expect(first).toEqual({ sent: 0, retrying: 2, failed: 0 });
      // Not due again until the backoff has passed.
      expect(await dispatchPending(db, failing, now)).toEqual({ sent: 0, retrying: 0, failed: 0 });
      for (let i = 0; i < 3; i++) {
        now = new Date(now.getTime() + 24 * 3600_000);
        await dispatchPending(db, failing, now);
      }
      now = new Date(now.getTime() + 24 * 3600_000);
      expect(await dispatchPending(db, failing, now)).toEqual({ sent: 0, retrying: 0, failed: 2 });
      const rows = await outbox();
      expect(rows.every((r) => r.status === "failed" && r.attempts === 5 && r.lastError === "HTTP 500")).toBe(true);
    });

    it("two dispatchers never send the same row", async () => {
      await feed(Array.from({ length: 3 }, () => "D"));
      const counts = new Map<string, number>();
      const slowOk: Sender = async (c) => {
        await new Promise((r) => setTimeout(r, 50));
        counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
      };
      await Promise.all([dispatchPending(db, slowOk), dispatchPending(db, slowOk)]);
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
      expect(counts.size).toBe(2);
    });
  });
});

describe("message formatting and senders (no database)", () => {
  const payload = {
    kind: "opened" as const,
    monitor: { id: "m", name: "My site", url: "https://example.com" },
    incident: { id: "i", startedAt: "2026-01-01T00:00:00.000Z", resolvedAt: null, cause: "timeout" },
  };

  it("formats opened, reminder and resolved messages", () => {
    expect(formatMessage(payload).subject).toBe("[DOWN] My site");
    expect(formatMessage({ ...payload, kind: "reminder", reminderNumber: 2 }).text).toContain("reminder 2");
    const resolved = formatMessage({
      ...payload,
      kind: "resolved",
      incident: { ...payload.incident, resolvedAt: "2026-01-01T01:30:00.000Z" },
    });
    expect(resolved.subject).toBe("[RECOVERED] My site");
    expect(resolved.text).toContain("Downtime: 1 h 30 min");
  });

  it("sends the right request for each channel type", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (u: string, init: RequestInit) => {
      calls.push({ url: u, init });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const send = createSender(fakeFetch, { RESEND_API_KEY: "key", RESEND_FROM: "alerts@example.com" } as NodeJS.ProcessEnv);
    const base = { id: "c", organizationId: "o", name: "n", isActive: true, createdAt: new Date() };

    await send({ ...base, type: "slack", config: { url: "https://hooks.slack.test/x" } }, payload);
    await send({ ...base, type: "webhook", config: { url: "https://hook.test/y" } }, payload);
    await send({ ...base, type: "email", config: { to: "me@example.com" } }, payload);

    expect(JSON.parse(calls[0]!.init.body as string).text).toContain("[DOWN] My site");
    expect(JSON.parse(calls[1]!.init.body as string)).toMatchObject({ kind: "opened", monitor: { name: "My site" } });
    expect(calls[2]!.url).toBe("https://api.resend.com/emails");
    expect((calls[2]!.init.headers as Record<string, string>).authorization).toBe("Bearer key");
    expect(JSON.parse(calls[2]!.init.body as string)).toMatchObject({ from: "alerts@example.com", to: ["me@example.com"] });
  });

  it("throws on a non-2xx response and when email is not configured", async () => {
    const bad = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    const base = { id: "c", organizationId: "o", name: "n", isActive: true, createdAt: new Date() };
    await expect(createSender(bad, {} as NodeJS.ProcessEnv)({ ...base, type: "slack", config: { url: "https://x.test/" } }, payload)).rejects.toThrow("HTTP 503");
    await expect(createSender(bad, {} as NodeJS.ProcessEnv)({ ...base, type: "email", config: { to: "a@b.co" } }, payload)).rejects.toThrow("not configured");
  });
});
