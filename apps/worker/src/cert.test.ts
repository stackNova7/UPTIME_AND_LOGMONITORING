import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDb,
  eq,
  monitors,
  notificationChannels,
  notificationOutbox,
  organizations,
  runMigrations,
  sql,
  type CertificateNotification,
} from "@upm/db";
import { checkCertificate, type CertificateOptions } from "./cert.js";
import { formatMessage } from "./notify.js";
import type { CertificateInfo } from "./check.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;
const DAY = 24 * 3600_000;
const HOUR = 3600_000;

describe("certificate alert messages", () => {
  const payload = (daysLeft: number): CertificateNotification => ({
    kind: "cert_expiring",
    monitor: { id: "m", name: "Shop", url: "https://shop.example" },
    certificate: { expiresAt: "2027-01-10T12:00:00.000Z", daysLeft, subject: "shop.example", issuer: "Let's Encrypt" },
  });

  it("says how long is left, when it expires and who issued it", () => {
    const soon = formatMessage(payload(9));
    expect(soon.subject).toBe("[CERT] Shop certificate expires in 9 days");
    expect(soon.text).toContain("Expires: 2027-01-10");
    expect(soon.text).toContain("Issued by: Let's Encrypt");
    expect(formatMessage(payload(1)).subject).toBe("[CERT] Shop certificate expires in 1 day");
    expect(formatMessage(payload(-2))).toMatchObject({ subject: "[CERT EXPIRED] Shop" });
    expect(formatMessage(payload(-2)).text).toContain("expired 2 days ago");
  });
});

d("certificate expiry checks (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  let orgId: string;
  let monitorId: string;
  const t0 = new Date("2026-12-01T00:00:00Z");

  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterAll(() => pool.end());

  beforeEach(async () => {
    const [org] = await db.insert(organizations).values({ name: "c", slug: `cert-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }).returning();
    orgId = org!.id;
    const [m] = await db.insert(monitors).values({ organizationId: orgId, name: "Shop", url: "https://shop.example" }).returning();
    monitorId = m!.id;
    await db.insert(notificationChannels).values([
      { organizationId: orgId, type: "slack", name: "slack", config: { url: "https://hooks.slack.test/x" } },
      { organizationId: orgId, type: "webhook", name: "hook", config: { url: "https://hook.test/y" } },
    ]);
  });

  const monitor = async () => (await db.select().from(monitors).where(eq(monitors.id, monitorId)))[0]!;
  const alerts = async () =>
    (await db.select().from(notificationOutbox).where(eq(notificationOutbox.monitorId, monitorId))).map((r) => r.payload as CertificateNotification);
  /** One reading at `now` of a certificate that expires at `expiresAt`. */
  const read = async (now: Date, expiresAt: Date, opts: CertificateOptions = {}) => {
    const probe = async (): Promise<CertificateInfo> => ({ expiresAt, subject: "shop.example", issuer: "Let's Encrypt" });
    return checkCertificate(db, await monitor(), { probe, now, ...opts });
  };

  it("stores the expiry, and stays quiet while it is far off", async () => {
    const expires = new Date(t0.getTime() + 60 * DAY);
    expect(await read(t0, expires)).toBe("fine");
    expect((await monitor()).certExpiresAt?.getTime()).toBe(expires.getTime());
    expect(await alerts()).toEqual([]);
  });

  it("reads again only once the last reading is 6 hours old", async () => {
    const expires = new Date(t0.getTime() + 60 * DAY);
    expect(await read(t0, expires)).toBe("fine");
    expect(await read(new Date(t0.getTime() + 5 * HOUR), expires)).toBe("skipped");
    expect(await read(new Date(t0.getTime() + 7 * HOUR), expires)).toBe("fine");
  });

  it("warns once in the window, once more in the last 3 days, and never twice for one stage", async () => {
    const expires = new Date(t0.getTime() + 10 * DAY + HOUR);
    expect(await read(t0, expires)).toBe("alerted");
    let sent = await alerts();
    expect(sent).toHaveLength(2); // one per active channel
    expect(sent[0]).toMatchObject({ kind: "cert_expiring", monitor: { name: "Shop" }, certificate: { daysLeft: 10, issuer: "Let's Encrypt" } });

    expect(await read(new Date(t0.getTime() + 1 * DAY), expires)).toBe("already alerted");
    expect(await read(new Date(t0.getTime() + 8 * DAY), expires)).toBe("alerted"); // 2 days left: the last warning
    expect(await read(new Date(t0.getTime() + 9 * DAY), expires)).toBe("already alerted");
    sent = await alerts();
    expect(sent.map((p) => p.certificate.daysLeft).sort((a, b) => a - b)).toEqual([2, 2, 10, 10]);
  });

  it("starts over for a renewed certificate", async () => {
    const old = new Date(t0.getTime() + 5 * DAY);
    expect(await read(t0, old)).toBe("alerted");
    // Renewed for 90 days: nothing to say. When that one nears its end, it is warned about too.
    const renewed = new Date(t0.getTime() + 90 * DAY);
    expect(await read(new Date(t0.getTime() + 1 * DAY), renewed)).toBe("fine");
    expect(await read(new Date(t0.getTime() + 80 * DAY), renewed)).toBe("alerted");
    expect((await alerts()).map((p) => p.certificate.daysLeft)).toEqual([5, 5, 10, 10]);
  });

  it("reports an expired certificate once, with negative days", async () => {
    const expired = new Date(t0.getTime() - 2 * DAY);
    expect(await read(t0, expired)).toBe("alerted");
    expect((await alerts())[0]!.certificate.daysLeft).toBe(-2);
    expect(await read(new Date(t0.getTime() + 7 * HOUR), expired)).toBe("already alerted");
  });

  it("honours a custom warning window", async () => {
    const expires = new Date(t0.getTime() + 20 * DAY);
    expect(await read(t0, expires)).toBe("fine");
    expect(await read(new Date(t0.getTime() + 7 * HOUR), expires, { warnDays: 30 })).toBe("alerted");
  });

  it("skips plain http and tcp monitors, and records a reading that failed", async () => {
    await db.update(monitors).set({ url: "http://shop.example" }).where(eq(monitors.id, monitorId));
    expect(await read(t0, new Date(t0.getTime() + DAY))).toBe("skipped");
    await db.update(monitors).set({ url: "tcp://db.example:5432", type: "tcp" }).where(eq(monitors.id, monitorId));
    expect(await read(t0, new Date(t0.getTime() + DAY))).toBe("skipped");

    await db.update(monitors).set({ url: "https://shop.example", type: "http" }).where(eq(monitors.id, monitorId));
    expect(await checkCertificate(db, await monitor(), { probe: async () => null, now: t0 })).toBe("unreadable");
    // The failed attempt still counts as a reading, so an unreachable site is not probed on every check.
    expect((await monitor()).certCheckedAt?.getTime()).toBe(t0.getTime());
    expect(await alerts()).toEqual([]);
  });

  it("lets only one of two concurrent readings through", async () => {
    const expires = new Date(t0.getTime() + 5 * DAY);
    const results = await Promise.all([read(t0, expires), read(t0, expires)]);
    expect(results.sort()).toEqual(["alerted", "skipped"]);
    expect(await alerts()).toHaveLength(2);
  });

  it("keeps outbox rows tied to an incident or, for certificates, to a monitor", async () => {
    const [channel] = await db.select().from(notificationChannels).where(eq(notificationChannels.organizationId, orgId));
    const bad = (kind: string, withMonitor: boolean) =>
      db.execute(sql`
        INSERT INTO notification_outbox (channel_id, kind, payload, monitor_id)
        VALUES (${channel!.id}, ${kind}, '{}'::jsonb, ${withMonitor ? monitorId : null})`);
    await expect(bad("cert_expiring", false)).rejects.toThrow();
    await expect(bad("opened", true)).rejects.toThrow(); // an incident alert needs its incident
    await expect(bad("something_else", true)).rejects.toThrow();
  });
});
