import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkResults, createDb, runMigrations } from "@upm/db";
import { createAuth } from "./auth.js";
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
});
