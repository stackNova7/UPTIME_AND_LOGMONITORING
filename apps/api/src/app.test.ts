import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkResults, createDb, incidents, runMigrations, sql } from "@upm/db";
import { createAuth, SIGNUPS_CLOSED } from "./auth.js";
import { buildApp } from "./app.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("API (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  let app: FastifyInstance;

  beforeAll(async () => {
    await runMigrations(pool);
    app = buildApp(db, createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:3000" }));
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  async function signUp(email: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: "http://localhost:3000" },
      payload: { email, password: "correct-horse-battery", name: "Tester" },
    });
    expect(res.statusCode).toBe(200);
    const cookies = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    expect(cookies).toContain("session_token");
    return cookies;
  }

  it("reports health publicly, and flags monitors the scheduler has left overdue", async () => {
    // Other tests leave monitors behind that nothing schedules here; push them out of the way.
    await db.execute(sql`UPDATE monitors SET next_run_at = now() + interval '1 hour' WHERE next_run_at < now()`);
    const healthy = await app.inject({ method: "GET", url: "/api/health" });
    expect(healthy.statusCode).toBe(200);
    expect(healthy.json()).toEqual({ ok: true });
    expect(healthy.headers["cache-control"]).toBe("no-store");

    const cookie = await signUp(`health-${Date.now()}@example.com`);
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "late", url: "https://example.com" } })).json();
    await db.execute(sql`UPDATE monitors SET next_run_at = now() - interval '10 minutes' WHERE id = ${m.id}`);
    const stuck = await app.inject({ method: "GET", url: "/api/health" });
    expect(stuck.statusCode).toBe(503);
    expect(stuck.json()).toEqual({ ok: false, reason: "scheduler" });

    // A paused monitor is never scheduled, so it is not overdue.
    await app.inject({ method: "PATCH", url: `/api/monitors/${m.id}`, headers: { cookie }, payload: { isActive: false } });
    await db.execute(sql`UPDATE monitors SET next_run_at = now() - interval '10 minutes' WHERE id = ${m.id}`);
    expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
  });

  it("rejects unauthenticated requests", async () => {
    expect((await app.inject({ method: "GET", url: "/api/monitors" })).statusCode).toBe(401);
  });

  it("monitor CRUD works for the signed-in organization", async () => {
    const cookie = await signUp(`crud-${Date.now()}@example.com`);
    const create = await app.inject({
      method: "POST",
      url: "/api/monitors",
      headers: { cookie },
      payload: { name: "site", url: "https://example.com", intervalSeconds: 30 },
    });
    expect(create.statusCode).toBe(201);
    const monitor = create.json();
    expect(monitor).toMatchObject({ name: "site", intervalSeconds: 30, isActive: true });

    const list = await app.inject({ method: "GET", url: "/api/monitors", headers: { cookie } });
    expect(list.json()).toHaveLength(1);

    const patch = await app.inject({
      method: "PATCH",
      url: `/api/monitors/${monitor.id}`,
      headers: { cookie },
      payload: { isActive: false },
    });
    expect(patch.json().isActive).toBe(false);

    await db.insert(checkResults).values({
      monitorId: monitor.id,
      checkedAt: new Date(),
      status: "up",
      responseTimeMs: 40,
      statusCode: 200,
    });
    const results = await app.inject({ method: "GET", url: `/api/monitors/${monitor.id}/results`, headers: { cookie } });
    expect(results.json()).toHaveLength(1);
    expect(results.json()[0]).toMatchObject({ status: "up", responseTimeMs: 40 });

    const del = await app.inject({ method: "DELETE", url: `/api/monitors/${monitor.id}`, headers: { cookie } });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/monitors/${monitor.id}`, headers: { cookie } })).statusCode).toBe(404);
  });

  it("validates input", async () => {
    const cookie = await signUp(`val-${Date.now()}@example.com`);
    const bad = (payload: object) =>
      app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload });
    expect((await bad({ name: "x", url: "not-a-url" })).statusCode).toBe(400);
    expect((await bad({ name: "x", url: "https://a.com", intervalSeconds: 5 })).statusCode).toBe(400);
    expect((await bad({ url: "https://a.com" })).statusCode).toBe(400);
  });

  it("accepts tcp monitors and rejects mismatched type and url", async () => {
    const cookie = await signUp(`tcp-${Date.now()}@example.com`);
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload });
    const ok = await post({ name: "db", url: "tcp://db.example.com:5432" });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().type).toBe("tcp");
    expect((await post({ name: "x", type: "http", url: "tcp://a.com:1" })).statusCode).toBe(400);
    expect((await post({ name: "x", type: "tcp", url: "https://a.com" })).statusCode).toBe(400);
    expect((await post({ name: "x", url: "tcp://no-port" })).statusCode).toBe(400);
  });

  it("keeps type and url consistent when a monitor is edited", async () => {
    const cookie = await signUp(`edit-${Date.now()}@example.com`);
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "e", url: "https://example.com" } })).json();
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/monitors/${m.id}`, headers: { cookie }, payload });

    const toTcp = await patch({ url: "tcp://db.internal:5432" });
    expect(toTcp.statusCode).toBe(200);
    expect(toTcp.json()).toMatchObject({ type: "tcp", url: "tcp://db.internal:5432" });
    expect((await patch({ url: "tcp://no-port" })).statusCode).toBe(400);
    expect((await patch({ type: "http" })).statusCode).toBe(400); // tcp url cannot become http by type alone
    const back = await patch({ url: "https://example.org", name: "renamed" });
    expect(back.json()).toMatchObject({ type: "http", url: "https://example.org", name: "renamed" });
    expect((await patch({ name: "again" })).statusCode).toBe(200);
  });

  it("manages notification channels and validates their config", async () => {
    const cookie = await signUp(`ch-${Date.now()}@example.com`);
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/channels", headers: { cookie }, payload });
    const slack = await post({ type: "slack", name: "ops", config: { url: "https://hooks.slack.com/services/x" } });
    expect(slack.statusCode).toBe(201);
    expect((await post({ type: "email", name: "me", config: { to: "me@example.com" } })).statusCode).toBe(201);
    expect((await post({ type: "slack", name: "x", config: { url: "http://insecure.example.com" } })).statusCode).toBe(400);
    expect((await post({ type: "webhook", name: "x", config: { url: "not a url" } })).statusCode).toBe(400);
    expect((await post({ type: "email", name: "x", config: { to: "nope" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/api/channels", headers: { cookie } })).json()).toHaveLength(2);

    const other = await signUp(`ch2-${Date.now()}@example.com`);
    expect((await app.inject({ method: "DELETE", url: `/api/channels/${slack.json().id}`, headers: { cookie: other } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/channels/${slack.json().id}`, headers: { cookie } })).statusCode).toBe(204);
  });

  it("lists and acknowledges incidents, scoped to the organization", async () => {
    const a = await signUp(`inc-a-${Date.now()}@example.com`);
    const b = await signUp(`inc-b-${Date.now()}@example.com`);
    const m = (
      await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie: a }, payload: { name: "s", url: "https://example.com" } })
    ).json();
    const [inc] = await db.insert(incidents).values({ monitorId: m.id, startedAt: new Date(), cause: "timeout" }).returning();

    const open = await app.inject({ method: "GET", url: "/api/incidents?open=true", headers: { cookie: a } });
    expect(open.json()).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: "/api/incidents", headers: { cookie: b } })).json()).toEqual([]);

    expect((await app.inject({ method: "POST", url: `/api/incidents/${inc!.id}/acknowledge`, headers: { cookie: b } })).statusCode).toBe(404);
    const ack = await app.inject({ method: "POST", url: `/api/incidents/${inc!.id}/acknowledge`, headers: { cookie: a } });
    expect(ack.statusCode).toBe(200);
    expect(ack.json().acknowledgedBy).toBeTruthy();
  });

  it("serves overview, stats, series and the public status page", async () => {
    const cookie = await signUp(`read-${Date.now()}@example.com`);
    const m = (
      await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "Public site", url: "https://example.com", isPublic: true } })
    ).json();
    const now = Date.now();
    // 9 up checks at 100..900ms and 1 down check, over the last 10 minutes.
    await db.insert(checkResults).values([
      ...Array.from({ length: 9 }, (_, i) => ({ monitorId: m.id, checkedAt: new Date(now - (i + 2) * 60_000), status: "up" as const, responseTimeMs: (i + 1) * 100, statusCode: 200 })),
      { monitorId: m.id, checkedAt: new Date(now - 60_000), status: "down" as const, responseTimeMs: 10000, error: "timeout" },
    ]);

    const ovRes = await app.inject({ method: "GET", url: "/api/overview", headers: { cookie } });
    if (ovRes.statusCode !== 200) throw new Error(ovRes.body);
    const overview = ovRes.json();
    expect(overview.monitors).toHaveLength(1);
    expect(overview.monitors[0]).toMatchObject({ name: "Public site", uptime24h: 90, lastResponseMs: 10000 });
    expect(overview.monitors[0].ticks).toHaveLength(10);
    expect(overview.monitors[0].ticks.at(-1).status).toBe("down");

    const stats = (await app.inject({ method: "GET", url: `/api/monitors/${m.id}/stats?window=24h`, headers: { cookie } })).json();
    expect(stats).toMatchObject({ checks: 10, up: 9, down: 1, uptime: 90, p50: 500 });
    expect(stats.p95).toBe(860); // percentiles ignore the failed check's timeout duration
    expect(stats.p99).toBe(892);

    const series = (await app.inject({ method: "GET", url: `/api/monitors/${m.id}/series?window=24h`, headers: { cookie } })).json();
    expect(series.bucketSeconds).toBe(900);
    expect(series.points.reduce((n: number, p: { up: number; down: number }) => n + p.up + p.down, 0)).toBe(10);
    expect((await app.inject({ method: "GET", url: `/api/monitors/${m.id}/stats?window=nope`, headers: { cookie } })).statusCode).toBe(400);

    const other = await signUp(`read2-${Date.now()}@example.com`);
    expect((await app.inject({ method: "GET", url: `/api/monitors/${m.id}/stats`, headers: { cookie: other } })).statusCode).toBe(404);

    // Public page: no cookie, no URLs, only monitors marked public.
    await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "Private", url: "https://secret.example.com" } });
    const slug = (await db.execute<{ slug: string }>(sql`SELECT o.slug FROM organizations o JOIN monitors m ON m.organization_id = o.id WHERE m.id = ${m.id}`)).rows[0]!.slug;
    const pub = await app.inject({ method: "GET", url: `/api/public/status/${slug}` });
    expect(pub.statusCode).toBe(200);
    const body = pub.json();
    expect(body.monitors.map((x: { name: string }) => x.name)).toEqual(["Public site"]);
    expect(JSON.stringify(body)).not.toContain("example.com");
    expect(body.overall).toBe("operational");
    expect((await app.inject({ method: "GET", url: "/api/public/status/no-such-org" })).statusCode).toBe(404);
  });

  it("serves 7d series from the rollup when it exists, matching raw counts", async () => {
    const [{ ok }] = (await db.execute<{ ok: boolean }>(sql`SELECT to_regclass('check_stats_15m') IS NOT NULL AS ok`)).rows as [{ ok: boolean }];
    if (!ok) return; // plain Postgres: the raw path is covered by the overview test
    const cookie = await signUp(`rollup-${Date.now()}@example.com`);
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "r", url: "https://example.com" } })).json();
    const now = Date.now();
    await db.insert(checkResults).values(
      Array.from({ length: 40 }, (_, i) => ({
        monitorId: m.id,
        checkedAt: new Date(now - (i + 1) * 60_000 * 20),
        status: (i % 10 === 0 ? "down" : "up") as "up" | "down",
        responseTimeMs: i % 10 === 0 ? null : 100 + i,
        statusCode: 200,
        error: null,
      })),
    );
    const res = await app.inject({ method: "GET", url: `/api/monitors/${m.id}/series?window=7d`, headers: { cookie } });
    const pts = res.json().points as { up: number; down: number; p50: number | null }[];
    expect(pts.reduce((n, p) => n + p.up + p.down, 0)).toBe(40);
    expect(pts.reduce((n, p) => n + p.down, 0)).toBe(4);
  });

  it("isolates organizations from each other", async () => {
    const a = await signUp(`orga-${Date.now()}@example.com`);
    const b = await signUp(`orgb-${Date.now()}@example.com`);
    const created = await app.inject({
      method: "POST",
      url: "/api/monitors",
      headers: { cookie: a },
      payload: { name: "private", url: "https://example.com" },
    });
    const id = created.json().id;

    expect((await app.inject({ method: "GET", url: `/api/monitors/${id}`, headers: { cookie: b } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/monitors/${id}/results`, headers: { cookie: b } })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/api/monitors/${id}`, headers: { cookie: b } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/monitors", headers: { cookie: b } })).json()).toEqual([]);
  });
  it("shows the certificate expiry, and forgets it when the address changes", async () => {
    const cookie = await signUp(`cert-${Date.now()}@example.com`);
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "shop", url: "https://shop.example" } })).json();
    expect(m.certExpiresAt).toBeNull();
    const expires = "2027-03-01T00:00:00.000Z";
    await db.execute(sql`
      UPDATE monitors SET cert_expires_at = ${expires}, cert_checked_at = now(), cert_alerted_expiry = ${expires}, cert_alerted_level = 14
      WHERE id = ${m.id}`);
    expect((await app.inject({ method: "GET", url: `/api/monitors/${m.id}`, headers: { cookie } })).json().certExpiresAt).toBe(expires);

    await app.inject({ method: "PATCH", url: `/api/monitors/${m.id}`, headers: { cookie }, payload: { name: "renamed" } });
    expect((await app.inject({ method: "GET", url: `/api/monitors/${m.id}`, headers: { cookie } })).json().certExpiresAt).toBe(expires);

    await app.inject({ method: "PATCH", url: `/api/monitors/${m.id}`, headers: { cookie }, payload: { url: "https://shop2.example" } });
    const { rows } = await db.execute<Record<string, unknown>>(sql`
      SELECT cert_expires_at, cert_checked_at, cert_alerted_expiry, cert_alerted_level FROM monitors WHERE id = ${m.id}`);
    expect(rows[0]).toEqual({ cert_expires_at: null, cert_checked_at: null, cert_alerted_expiry: null, cert_alerted_level: null });
  });

  it("checks a monitor right away after its target, interval or pause changes, and not after a rename", async () => {
    const cookie = await signUp(`resched-${Date.now()}@example.com`);
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "slow", url: "https://example.com", intervalSeconds: 3600 } })).json();
    const later = new Date(Date.now() + 3600_000);
    const nextRun = async () => (await db.execute<{ t: Date }>(sql`SELECT next_run_at AS t FROM monitors WHERE id = ${m.id}`)).rows[0]!.t;
    const push = () => db.execute(sql`UPDATE monitors SET next_run_at = ${later} WHERE id = ${m.id}`);
    const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/monitors/${m.id}`, headers: { cookie }, payload });

    for (const change of [{ intervalSeconds: 30 }, { url: "https://example.org" }, { isActive: true }]) {
      await push();
      expect((await patch(change)).statusCode).toBe(200);
      expect(new Date(await nextRun()).getTime()).toBeLessThanOrEqual(Date.now());
    }
    await push();
    await patch({ name: "renamed" });
    expect(new Date(await nextRun()).getTime()).toBe(later.getTime());
  });

  it("closes sign-ups to everyone but the first account when asked to", async () => {
    const closed = buildApp(db, createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:3000", allowSignUp: false }));
    await closed.ready();
    try {
      // The test database already has accounts, so this one is not the first.
      const res = await closed.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        headers: { origin: "http://localhost:3000" },
        payload: { email: `closed-${Date.now()}@example.com`, password: "correct-horse-battery", name: "Stranger" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().message).toBe(SIGNUPS_CLOSED);
    } finally {
      await closed.close();
    }
  });
});
