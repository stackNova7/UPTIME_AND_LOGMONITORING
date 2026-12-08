import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, runMigrations, sql } from "@upm/db";
import { createAuth } from "./auth.js";
import { buildApp } from "./app.js";
import { hashKey } from "./logs.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("logs (real Postgres)", () => {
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

  async function signUp(label: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: "http://localhost:3000" },
      payload: { email: `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`, password: "correct-horse-battery", name: "Tester" },
    });
    const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    return { cookie, orgId: me.json().organization.id as string };
  }
  async function newKey(cookie: string, name = "ci") {
    const res = await app.inject({ method: "POST", url: "/api/api-keys", headers: { cookie }, payload: { name } });
    expect(res.statusCode).toBe(201);
    return res.json() as { id: string; key: string; prefix: string };
  }
  const ingest = (key: string | undefined, payload: unknown) =>
    app.inject({ method: "POST", url: "/api/logs", headers: key ? { authorization: `Bearer ${key}` } : {}, payload: payload as object });

  /**
   * The timeline rollup (TimescaleDB only) shows entries newer than its last refresh at once,
   * but entries that land in buckets it already refreshed wait for its next run (every 5
   * minutes). Tests insert backdated entries, so they refresh it, as that run would.
   */
  async function refreshRollup() {
    const exists = await db.execute<{ ok: boolean }>(sql`SELECT to_regclass('log_counts_15m') IS NOT NULL AS ok`);
    if (!exists.rows[0]?.ok) return;
    for (let attempt = 0; ; attempt++) {
      try {
        await db.execute(sql`CALL refresh_continuous_aggregate('log_counts_15m', NULL, NULL)`);
        return;
      } catch (err) {
        // The policy's own run may be refreshing at the same moment.
        if (attempt > 20 || !String((err as { cause?: Error }).cause?.message ?? err).includes("concurrent refresh")) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  it("stores only a hash of the key, shows the key once, and revokes", async () => {
    const { cookie, orgId } = await signUp("keys");
    const k = await newKey(cookie);
    expect(k.key).toMatch(/^upm_[A-Za-z0-9_-]{43}$/);
    expect(k.key.startsWith(k.prefix)).toBe(true);

    const stored = await db.execute<Record<string, unknown>>(sql`SELECT * FROM api_keys WHERE organization_id = ${orgId}`);
    expect(JSON.stringify(stored.rows)).not.toContain(k.key);
    expect(stored.rows[0]!.key_hash).toBe(hashKey(k.key));

    const list = await app.inject({ method: "GET", url: "/api/api-keys", headers: { cookie } });
    expect(JSON.stringify(list.json())).not.toContain(k.key);
    expect(list.json()[0]).toMatchObject({ id: k.id, name: "ci", prefix: k.prefix });

    expect((await ingest(k.key, { service: "web", logs: [{ message: "hello" }] })).statusCode).toBe(202);
    expect((await app.inject({ method: "DELETE", url: `/api/api-keys/${k.id}`, headers: { cookie } })).statusCode).toBe(204);
    expect((await ingest(k.key, { service: "web", logs: [{ message: "after revoke" }] })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/api/api-keys/${k.id}`, headers: { cookie } })).statusCode).toBe(404);
  });

  it("rejects missing, wrong and cross-organization credentials", async () => {
    const a = await signUp("authz-a");
    const b = await signUp("authz-b");
    const keyA = await newKey(a.cookie);
    const body = { service: "web", logs: [{ message: "x" }] };
    expect((await ingest(undefined, body)).statusCode).toBe(401);
    expect((await ingest("upm_not-a-real-key", body)).statusCode).toBe(401);
    // A session cookie is not an API key, and one organization cannot revoke another's key.
    expect((await app.inject({ method: "POST", url: "/api/logs", headers: { cookie: a.cookie }, payload: body })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/api/api-keys/${keyA.id}`, headers: { cookie: b.cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/logs", headers: {} })).statusCode).toBe(401);
  });

  it("validates batches and clamps far-future timestamps", async () => {
    const { cookie, orgId } = await signUp("validate");
    const { key } = await newKey(cookie);
    const status = async (payload: unknown) => (await ingest(key, payload)).statusCode;

    expect(await status({ logs: [] })).toBe(400);
    expect(await status({ logs: [{ message: "no service anywhere" }] })).toBe(400);
    expect(await status({ service: "s", logs: [{ message: "x", level: "loud" }] })).toBe(400);
    expect(await status({ service: "s", logs: [{ message: "" }] })).toBe(400);
    expect(await status({ service: "s", logs: Array.from({ length: 501 }, () => ({ message: "x" })) })).toBe(400);
    expect(await status({ service: "s", logs: [{ message: "x", attrs: { big: "y".repeat(9000) } }] })).toBe(400);
    expect(await status({ service: "s", logs: Array.from({ length: 500 }, (_, i) => ({ message: `m${i}` })) })).toBe(202);

    const future = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
    expect(await status({ service: "clock", logs: [{ message: "from the future", timestamp: future }] })).toBe(202);
    const { rows } = await db.execute<{ ts: Date }>(sql`SELECT ts FROM log_entries WHERE organization_id = ${orgId} AND service = 'clock'`);
    expect(new Date(rows[0]!.ts).getTime()).toBeLessThan(Date.now() + 6 * 60_000);

    const stored = await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM log_entries WHERE organization_id = ${orgId}`);
    expect(Number(stored.rows[0]!.n)).toBe(501); // the 500 batch and the one clock entry; rejected batches stored nothing
  });

  it("searches by text, service and level, pages with a cursor, and isolates organizations", async () => {
    const a = await signUp("search-a");
    const b = await signUp("search-b");
    const ka = await newKey(a.cookie);
    const kb = await newKey(b.cookie);
    const now = Date.now();
    const at = (minAgo: number) => new Date(now - minAgo * 60_000).toISOString();
    await ingest(ka.key, {
      logs: [
        { service: "api", level: "error", message: "payment failed: card_declined for order 4411", timestamp: at(1) },
        { service: "api", level: "info", message: "order 4411 created", timestamp: at(2) },
        { service: "worker", level: "warn", message: "queue depth high", timestamp: at(3) },
        { service: "worker", level: "error", message: "connection reset by peer", timestamp: at(4) },
        { service: "web", level: "debug", message: "rendered /checkout", timestamp: at(5) },
      ],
    });
    await ingest(kb.key, { service: "api", logs: [{ message: "payment failed: other tenant's secret" }] });

    const get = async (qs: string, cookie = a.cookie) => (await app.inject({ method: "GET", url: `/api/logs?${qs}`, headers: { cookie } })).json();

    expect((await get("")).entries).toHaveLength(5);
    expect((await get("q=card_declined")).entries.map((e: { message: string }) => e.message)).toEqual(["payment failed: card_declined for order 4411"]);
    expect((await get("q=4411")).entries).toHaveLength(2);
    expect((await get("q=payment")).entries).toHaveLength(1); // the other tenant's "payment" line is not visible
    expect((await get("service=worker")).entries).toHaveLength(2);
    expect((await get("level=error")).entries).toHaveLength(2);
    expect((await get("level=warn,error&service=worker")).entries).toHaveLength(2);
    expect((await get("q=payment", b.cookie)).entries).toHaveLength(1);
    expect((await get("q=%22%20OR%201%3D1%20--")).entries).toHaveLength(0); // odd input is just text, not SQL

    const first = await get("limit=2");
    expect(first.entries.map((e: { message: string }) => e.message)).toEqual(["payment failed: card_declined for order 4411", "order 4411 created"]);
    expect(first.nextBefore).toBeTruthy();
    const second = await get(`limit=2&before=${encodeURIComponent(first.nextBefore)}`);
    expect(second.entries.map((e: { service: string }) => e.service)).toEqual(["worker", "worker"]);
    const third = await get(`limit=2&before=${encodeURIComponent(second.nextBefore)}`);
    expect(third.entries).toHaveLength(1);
    expect(third.nextBefore).toBeNull();

    const services = (await app.inject({ method: "GET", url: "/api/logs/services", headers: { cookie: a.cookie } })).json();
    expect(services).toEqual(["api", "web", "worker"]);
  });

  it("pages through entries that share one timestamp without skipping or repeating any", async () => {
    const { cookie } = await signUp("same-ts");
    const { key } = await newKey(cookie);
    // No timestamps: the whole batch is stored with the same ts.
    expect((await ingest(key, { service: "s", logs: Array.from({ length: 25 }, (_, i) => ({ message: `same ${i}` })) })).statusCode).toBe(202);

    const seen: string[] = [];
    let before: string | null = null;
    for (let i = 0; i < 10; i++) {
      const qs: string = `limit=10${before ? `&before=${encodeURIComponent(before)}` : ""}`;
      const page = (await app.inject({ method: "GET", url: `/api/logs?${qs}`, headers: { cookie } })).json();
      seen.push(...page.entries.map((e: { message: string }) => e.message));
      before = page.nextBefore;
      if (!before) break;
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect((await app.inject({ method: "GET", url: "/api/logs?before=not-a-cursor", headers: { cookie } })).statusCode).toBe(400);
  });

  it("matches words by prefix and keeps websearch syntax", async () => {
    const { cookie } = await signUp("prefix");
    const { key } = await newKey(cookie);
    await ingest(key, {
      service: "api",
      logs: [
        { message: "payment failed: card_declined" },
        { message: "upstream timeout after 30s" },
        { message: "refund issued for card_declined order" },
      ],
    });
    const hits = async (q: string) =>
      (await app.inject({ method: "GET", url: `/api/logs?q=${encodeURIComponent(q)}`, headers: { cookie } })).json().entries.length;
    expect(await hits("card_decl")).toBe(2);
    expect(await hits("time")).toBe(1);
    expect(await hits("card_decl -refund")).toBe(1);
    expect(await hits('"payment fail"')).toBe(1);
    expect(await hits("declined or upstream")).toBe(3);
    expect(await hits("it's")).toBe(0);
  });

  it("tails new entries after the first page, with filters, and skips what did not match", async () => {
    const { cookie } = await signUp("tail");
    const { key } = await newKey(cookie);
    await ingest(key, { service: "api", logs: [{ message: "before the page" }] });
    const first = (await app.inject({ method: "GET", url: "/api/logs?level=error", headers: { cookie } })).json();
    expect(first.entries).toHaveLength(0);
    expect(first.tailAfter).toMatch(/^\d+$/);

    await ingest(key, {
      service: "api",
      logs: [
        { level: "info", message: "not an error" },
        { level: "error", message: "late error", timestamp: new Date(Date.now() - 3600_000).toISOString() },
      ],
    });
    const tail = (await app.inject({ method: "GET", url: `/api/logs/tail?level=error&after=${first.tailAfter}`, headers: { cookie } })).json();
    // Found by arrival order even though its timestamp is an hour old.
    expect(tail.entries.map((e: { message: string }) => e.message)).toEqual(["late error"]);
    expect(tail.more).toBe(false);
    expect(BigInt(tail.after)).toBeGreaterThan(BigInt(first.tailAfter));

    const again = (await app.inject({ method: "GET", url: `/api/logs/tail?level=error&after=${tail.after}`, headers: { cookie } })).json();
    expect(again.entries).toHaveLength(0);
    expect(again.after).toBe(tail.after);
  });

  it("finds rare matches past the recently scanned rows, through the indexes, in order and without gaps", async () => {
    // Only the newest 50 rows are tested directly, so anything older needs step 2.
    const small = buildApp(db, createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:3000" }), {
      logSearchScanRows: 50,
    });
    await small.ready();
    try {
      const { cookie, orgId } = await signUp("two-step");
      // 300 routine rows over the last 2 hours, and below them 7 rare rows and 5 errors spread
      // over the last 3 days, so step 2 has to widen its window past 1 h, 6 h and 1 day.
      await db.execute(sql`
        INSERT INTO log_entries (organization_id, ts, service, level, message)
        SELECT ${orgId}, now() - make_interval(secs => g * 24), 'api', 'info', 'checkout page served'
        FROM generate_series(1, 300) g`);
      await db.execute(sql`
        INSERT INTO log_entries (organization_id, ts, service, level, message)
        SELECT ${orgId}, now() - make_interval(hours => 3 + g * 9), 'billing', 'warn', 'ledger reconciliation_drift ' || g
        FROM generate_series(1, 7) g`);
      await db.execute(sql`
        INSERT INTO log_entries (organization_id, ts, service, level, message)
        SELECT ${orgId}, now() - make_interval(hours => 5 + g * 11), 'billing', 'error', 'charge failed ' || g
        FROM generate_series(1, 5) g`);
      const from = encodeURIComponent(new Date(Date.now() - 7 * 24 * 3600_000).toISOString());
      const get = async (qs: string) => {
        const res = await small.inject({ method: "GET", url: `/api/logs?from=${from}&${qs}`, headers: { cookie } });
        expect(res.statusCode).toBe(200);
        return res.json() as { entries: { id: string; ts: string; message: string; level: string }[]; nextBefore: string | null };
      };

      const rare = await get("q=reconcil");
      expect(rare.entries.map((e) => e.message)).toEqual(Array.from({ length: 7 }, (_, i) => `ledger reconciliation_drift ${i + 1}`));
      expect((await get("q=zzzz")).entries).toHaveLength(0);
      const errors = await get("level=error,fatal");
      expect(errors.entries.map((e) => e.message)).toEqual(Array.from({ length: 5 }, (_, i) => `charge failed ${i + 1}`));
      expect((await get("level=warn,error,fatal")).entries).toHaveLength(12);
      // A common term is answered from the recent rows and still returns the newest first.
      const common = await get("q=checkout&limit=10");
      expect(common.entries).toHaveLength(10);
      expect(common.entries[0]!.message).toBe("checkout page served");

      // Paging through the rare matches two at a time visits each exactly once, newest first.
      const seen: string[] = [];
      let before: string | null = null;
      do {
        const page = await get(`q=reconcil&limit=2${before ? `&before=${encodeURIComponent(before)}` : ""}`);
        seen.push(...page.entries.map((e) => e.message));
        before = page.nextBefore;
      } while (before);
      expect(seen).toEqual(rare.entries.map((e) => e.message));
    } finally {
      await small.close();
    }
  });

  it("pages through rows that differ only in microseconds", async () => {
    const { cookie, orgId } = await signUp("micros");
    // 30 rows inside one millisecond: a cursor rounded to milliseconds would skip some.
    await db.execute(sql`
      INSERT INTO log_entries (organization_id, ts, service, level, message)
      SELECT ${orgId}, date_trunc('milliseconds', now()) - interval '1 minute' + make_interval(secs => g / 1000000.0), 's', 'info', 'm' || g
      FROM generate_series(1, 30) g`);
    const seen: string[] = [];
    let before: string | null = null;
    do {
      const qs: string = `limit=7${before ? `&before=${encodeURIComponent(before)}` : ""}`;
      const page = (await app.inject({ method: "GET", url: `/api/logs?${qs}`, headers: { cookie } })).json();
      seen.push(...page.entries.map((e: { message: string }) => e.message));
      before = page.nextBefore;
    } while (before);
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
  });

  it("lists the window's error spikes with the timeline, for the caller's organization and filtered service", async () => {
    const a = await signUp("spikes-a");
    const b = await signUp("spikes-b");
    const spike = (orgId: string, service: string, startedAgo: string, resolvedAgo: string | null) => db.execute(sql`
      INSERT INTO log_spikes (organization_id, service, started_at, resolved_at, baseline_per_window, threshold, errors_at_start, peak_errors, samples)
      VALUES (${orgId}, ${service}, now() - ${startedAgo}::interval, ${resolvedAgo ? sql`now() - ${resolvedAgo}::interval` : sql`NULL`},
              1.5, 10, 35, 60, '[{"message": "payment failed #", "count": 30}]'::jsonb)`);
    await spike(a.orgId, "checkout", "2 hours", "90 minutes");
    await spike(a.orgId, "api", "10 minutes", null); // still going
    await spike(a.orgId, "worker", "3 days", "3 days"); // before the 24 hour window
    await spike(b.orgId, "checkout", "1 hour", null); // someone else's

    const timeline = async (cookie: string, qs = "") =>
      (await app.inject({ method: "GET", url: `/api/logs/timeline?window=24h${qs}`, headers: { cookie } })).json();
    const day = await timeline(a.cookie);
    expect(day.spikes.map((s: { service: string }) => s.service)).toEqual(["api", "checkout"]); // newest first
    expect(day.spikes[1]).toMatchObject({
      service: "checkout",
      windowMinutes: 5,
      errors: 35,
      peakErrors: 60,
      normalPerWindow: 1.5,
      samples: [{ message: "payment failed #", count: 30 }],
    });
    expect(day.spikes[0].resolvedAt).toBeNull();
    expect((await timeline(a.cookie, "&service=checkout")).spikes).toHaveLength(1);
    expect((await timeline(a.cookie, "")).spikes.some((s: { service: string }) => s.service === "worker")).toBe(false);
    expect((await app.inject({ method: "GET", url: "/api/logs/timeline?window=7d", headers: { cookie: a.cookie } })).json().spikes).toHaveLength(3);
    expect((await timeline(b.cookie)).spikes).toHaveLength(1);
  });

  it("counts the timeline the same as the raw rows, with service and level filters", async () => {
    const { cookie, orgId } = await signUp("timeline-filters");
    await db.execute(sql`
      INSERT INTO log_entries (organization_id, ts, service, level, message)
      SELECT ${orgId}, now() - make_interval(mins => g * 7),
             (ARRAY['api', 'web'])[1 + g % 2], (ARRAY['info', 'warn', 'error'])[1 + g % 3], 'line ' || g
      FROM generate_series(1, 400) g`);
    await refreshRollup();
    const raw = async (where: string) =>
      Number((await db.execute<{ n: string }>(sql.raw(`SELECT count(*) AS n FROM log_entries WHERE organization_id = '${orgId}' AND ts >= now() - interval '7 days' AND ${where}`))).rows[0]!.n);
    const timeline = async (qs: string) => {
      const res = (await app.inject({ method: "GET", url: `/api/logs/timeline?window=7d&${qs}`, headers: { cookie } })).json();
      return {
        total: res.buckets.reduce((n: number, b: { total: number }) => n + b.total, 0),
        errors: res.buckets.reduce((n: number, b: { errors: number }) => n + b.errors, 0),
      };
    };
    expect(await timeline("")).toEqual({ total: await raw("true"), errors: await raw("level = 'error'") });
    expect((await timeline("service=web")).total).toBe(await raw("service = 'web'"));
    expect((await timeline("level=warn,error")).total).toBe(await raw("level IN ('warn', 'error')"));
    expect((await timeline("q=line")).total).toBe(400);
  });

  it("limits entries per organization per minute and says when to retry", async () => {
    const limited = buildApp(db, createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:3000" }), {
      logIngestPerMinute: 10,
    });
    await limited.ready();
    try {
      const { cookie } = await signUp("limit");
      const { key } = await newKey(cookie);
      const send = (n: number) =>
        limited.inject({ method: "POST", url: "/api/logs", headers: { authorization: `Bearer ${key}` }, payload: { service: "s", logs: Array.from({ length: n }, () => ({ message: "x" })) } });
      expect((await send(8)).statusCode).toBe(202);
      const refused = await send(5);
      expect(refused.statusCode).toBe(429);
      expect(Number(refused.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      // The refused batch did not use up the budget, so what is left still fits.
      expect((await send(2)).statusCode).toBe(202);
    } finally {
      await limited.close();
    }
  });

  it("builds a timeline with error counts and the incidents in the window", async () => {
    const { cookie, orgId } = await signUp("timeline");
    const { key } = await newKey(cookie);
    const now = Date.now();
    await ingest(key, {
      service: "api",
      logs: [
        ...Array.from({ length: 6 }, (_, i) => ({ level: "error", message: `boom ${i}`, timestamp: new Date(now - 20 * 60_000 - i * 1000).toISOString() })),
        ...Array.from({ length: 4 }, (_, i) => ({ level: "info", message: `ok ${i}`, timestamp: new Date(now - 3 * 3600_000 - i * 1000).toISOString() })),
      ],
    });
    const m = (await app.inject({ method: "POST", url: "/api/monitors", headers: { cookie }, payload: { name: "Checkout", url: "https://example.com" } })).json();
    await db.execute(sql`INSERT INTO incidents (monitor_id, started_at, cause) VALUES (${m.id}, now() - interval '25 minutes', 'Returned 503')`);
    await refreshRollup();

    const res = (await app.inject({ method: "GET", url: "/api/logs/timeline?window=24h", headers: { cookie } })).json();
    expect(res.bucketSeconds).toBe(900);
    expect(res.buckets.length).toBeGreaterThanOrEqual(96);
    expect(res.buckets.reduce((n: number, b: { total: number }) => n + b.total, 0)).toBe(10);
    expect(res.buckets.reduce((n: number, b: { errors: number }) => n + b.errors, 0)).toBe(6);
    expect(res.incidents).toHaveLength(1);
    expect(res.incidents[0]).toMatchObject({ monitorName: "Checkout", resolvedAt: null });

    // The timeline honours the same filters as search.
    const onlyErrors = (await app.inject({ method: "GET", url: "/api/logs/timeline?window=24h&level=error", headers: { cookie } })).json();
    expect(onlyErrors.buckets.reduce((n: number, b: { total: number }) => n + b.total, 0)).toBe(6);
    expect(orgId).toBeTruthy();
  });
});
