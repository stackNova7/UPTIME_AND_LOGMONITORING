import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "@upm/db";
import { createAuth } from "./auth.js";
import { buildApp } from "./app.js";

const url = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const d = url && redisUrl ? describe : describe.skip;

d("live stream (real Postgres + Redis)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  const pub = new Redis(redisUrl ?? "redis://unused", { lazyConnect: true });
  let app: FastifyInstance;
  let base: string;

  beforeAll(async () => {
    await runMigrations(pool);
    app = buildApp(db, createAuth(db, { secret: "test-secret-test-secret-test-secret-1234", baseURL: "http://localhost:3000" }), { redisUrl });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    await pub.connect();
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
    pub.disconnect();
  });

  async function signUp(email: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      headers: { origin: "http://localhost:3000" },
      payload: { email, password: "correct-horse-battery", name: "Tester" },
    });
    const cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
    return { cookie, orgId: me.json().organization.id as string };
  }

  async function open(cookie: string) {
    const ctl = new AbortController();
    const res = await fetch(`${base}/api/stream`, { headers: { cookie }, signal: ctl.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    // One read stays pending across polls; starting a new read each time would drop whatever the
    // abandoned one receives.
    let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
    const poll = async () => {
      pending ??= reader.read();
      const r = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 100))]);
      if (r) {
        pending = undefined;
        if (!r.done) buf += dec.decode(r.value);
      }
    };
    const read = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !buf.includes("data:")) await poll();
      return buf;
    };
    /** Reads everything that arrives within `ms`, whatever is already buffered. */
    const drain = async (ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) await poll();
      return buf;
    };
    return { res, read, drain, close: () => ctl.abort() };
  }

  it("requires a session", async () => {
    expect((await fetch(`${base}/api/stream`)).status).toBe(401);
  });

  it("delivers events for the caller's organization only", async () => {
    const a = await signUp(`live-a-${Date.now()}@example.com`);
    const b = await signUp(`live-b-${Date.now()}@example.com`);
    const sa = await open(a.cookie);
    const sb = await open(b.cookie);
    expect(sa.res.headers.get("content-type")).toContain("text/event-stream");
    await new Promise((r) => setTimeout(r, 300)); // let both subscriptions register

    await pub.publish(`live:${a.orgId}`, JSON.stringify({ type: "check", monitorId: "m1", status: "down", state: "down" }));

    const gotA = await sa.read(2000);
    expect(gotA).toContain('"monitorId":"m1"');
    expect(await sb.read(500)).not.toContain("data:");
    sa.close();
    sb.close();
  });

  it("announces stored logs on the stream, coalesced into one event per burst", async () => {
    const a = await signUp(`live-logs-${Date.now()}@example.com`);
    const key = (await app.inject({ method: "POST", url: "/api/api-keys", headers: { cookie: a.cookie }, payload: { name: "live" } })).json().key as string;
    const s = await open(a.cookie);
    try {
      await new Promise((r) => setTimeout(r, 300));
      for (let i = 0; i < 5; i++) {
        const res = await app.inject({ method: "POST", url: "/api/logs", headers: { authorization: `Bearer ${key}` }, payload: { service: "s", logs: [{ message: `m${i}` }] } });
        expect(res.statusCode).toBe(202);
      }
      const first = await s.read(2000);
      expect(first).toContain('"type":"logs"');
      // Five quick batches make one event now and one trailing event a second later, not five.
      const all = await s.drain(1800);
      const events = all.split('"type":"logs"').length - 1;
      expect(events).toBeGreaterThanOrEqual(2);
      expect(events).toBeLessThanOrEqual(3); // a third only if the five requests took over a second
    } finally {
      s.close();
    }
  });
});
