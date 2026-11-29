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
