import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkResults, createDb, eq, monitors, organizations, runMigrations } from "@upm/db";

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const d = databaseUrl && redisUrl ? describe : describe.skip;

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../../../..");

d("crash recovery (real worker processes, Postgres, Redis)", () => {
  const { db, pool } = createDb(databaseUrl ?? "postgres://unused");
  const queueName = `checks-crash-${Date.now()}`;
  const children: ChildProcess[] = [];
  let server: http.Server;
  let hits = 0;
  let redis: Redis;
  let queue: Queue;

  beforeAll(async () => {
    await runMigrations(pool);
    redis = new Redis(redisUrl!, { maxRetriesPerRequest: null });
    queue = new Queue(queueName, { connection: redis });
    server = http.createServer((_req, res) => {
      hits++;
      setTimeout(() => res.end("ok"), 1500); // long enough to kill the worker mid-check
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });

  afterAll(async () => {
    children.forEach((c) => c.kill("SIGKILL"));
    await queue.obliterate({ force: true });
    await queue.close();
    await redis.quit();
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });

  const startWorker = () => {
    const child = spawn(process.execPath, ["--import", "tsx", "apps/worker/src/main.ts"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        WORKER_ROLE: "worker",
        QUEUE_NAME: queueName,
        LOCK_DURATION_MS: "1500",
        STALLED_INTERVAL_MS: "500",
      },
      stdio: "ignore",
    });
    children.push(child);
    return child;
  };

  const waitFor = async <T>(fn: () => Promise<T | undefined | false>, ms = 25_000): Promise<T> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("timed out waiting");
  };

  it("a worker killed mid-check loses nothing and duplicates nothing", async () => {
    const [org] = await db.insert(organizations).values({ name: "c", slug: `c-${Date.now()}` }).returning();
    const port = (server.address() as AddressInfo).port;
    const [m] = await db
      .insert(monitors)
      .values({ organizationId: org!.id, name: "slow", url: `http://127.0.0.1:${port}/`, isActive: true })
      .returning();
    const slot = Date.now();

    const first = startWorker();
    await queue.add("check", { monitorId: m!.id, scheduledFor: slot }, { jobId: `${m!.id}_${slot}` });

    // The worker is mid-check once the target has seen the request.
    await waitFor(async () => hits >= 1);
    first.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
    expect(await db.select().from(checkResults).where(eq(checkResults.monitorId, m!.id))).toHaveLength(0);

    startWorker(); // replacement picks up the stalled job

    const rows = await waitFor(async () => {
      const r = await db.select().from(checkResults).where(eq(checkResults.monitorId, m!.id));
      return r.length ? r : false;
    });
    await new Promise((r) => setTimeout(r, 1500)); // give any duplicate time to appear
    const final = await db.select().from(checkResults).where(eq(checkResults.monitorId, m!.id));

    expect(rows[0]).toMatchObject({ status: "up", statusCode: 200 });
    expect(final).toHaveLength(1);
    expect(final[0]!.checkedAt.getTime()).toBe(slot);
    expect(hits).toBeGreaterThanOrEqual(2); // the check really was re-run after the crash
  });

  it("enqueueing the same slot twice runs it once", async () => {
    const [org] = await db.insert(organizations).values({ name: "d", slug: `d-${Date.now()}` }).returning();
    const [m] = await db
      .insert(monitors)
      .values({ organizationId: org!.id, name: "dup", url: "http://127.0.0.1:1/" })
      .returning();
    const slot = Date.now();
    const opts = { jobId: `${m!.id}_${slot}` };
    await queue.add("check", { monitorId: m!.id, scheduledFor: slot }, opts);
    await queue.add("check", { monitorId: m!.id, scheduledFor: slot }, opts);
    const counts = await queue.getJobCounts("waiting", "active", "completed", "failed", "delayed");
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2); // 1 from test above + this one
  });
});
