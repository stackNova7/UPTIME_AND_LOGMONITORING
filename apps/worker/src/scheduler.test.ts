import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkResults, createDb, eq, monitors, organizations, runMigrations } from "@upm/db";
import { processCheck } from "./processor.js";
import { schedulerTick, type CheckQueue } from "./scheduler.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("scheduler and processor (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  let orgId: string;

  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterAll(() => pool.end());

  beforeEach(async () => {
    await db.delete(monitors);
    await db.delete(organizations);
    const [org] = await db.insert(organizations).values({ name: "t", slug: `t-${Date.now()}` }).returning();
    orgId = org!.id;
  });

  const fakeQueue = () => {
    const jobs: { data: { monitorId: string }; jobId: string }[] = [];
    const queue: CheckQueue = {
      add: async (_n, data, opts) => void jobs.push({ data, jobId: opts.jobId }),
    };
    return { jobs, queue };
  };

  it("enqueues due monitors once and advances next_run_at", async () => {
    const past = new Date(Date.now() - 5_000);
    const [m] = await db
      .insert(monitors)
      .values({ organizationId: orgId, name: "a", url: "http://x", intervalSeconds: 60, nextRunAt: past })
      .returning();
    const { jobs, queue } = fakeQueue();

    expect(await schedulerTick(db, queue)).toBe(1);
    expect(jobs).toEqual([{ data: { monitorId: m!.id }, jobId: `${m!.id}_${past.getTime()}` }]);

    // Second pass: nothing is due any more.
    expect(await schedulerTick(db, queue)).toBe(0);
    const [after] = await db.select().from(monitors).where(eq(monitors.id, m!.id));
    expect(after!.nextRunAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("skips paused and not-yet-due monitors", async () => {
    await db.insert(monitors).values([
      { organizationId: orgId, name: "paused", url: "http://x", isActive: false, nextRunAt: new Date(0) },
      { organizationId: orgId, name: "later", url: "http://x", nextRunAt: new Date(Date.now() + 60_000) },
    ]);
    const { jobs, queue } = fakeQueue();
    expect(await schedulerTick(db, queue)).toBe(0);
    expect(jobs).toHaveLength(0);
  });

  it("two concurrent schedulers never take the same monitor", async () => {
    await db.insert(monitors).values(
      Array.from({ length: 50 }, (_, i) => ({
        organizationId: orgId,
        name: `m${i}`,
        url: "http://x",
        nextRunAt: new Date(Date.now() - 1000),
      })),
    );
    const a = fakeQueue();
    const b = fakeQueue();
    await Promise.all([schedulerTick(db, a.queue, new Date(), 30), schedulerTick(db, b.queue, new Date(), 30)]);
    const ids = [...a.jobs, ...b.jobs].map((j) => j.data.monitorId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(50);
  });

  it("processCheck stores a result and ignores deleted or paused monitors", async () => {
    const [m] = await db.insert(monitors).values({ organizationId: orgId, name: "a", url: "http://x" }).returning();
    const stored = await processCheck(db, m!.id, async () => ({
      status: "up",
      responseTimeMs: 12,
      statusCode: 200,
      error: null,
    }));
    expect(stored).toBe(true);
    const rows = await db.select().from(checkResults).where(eq(checkResults.monitorId, m!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "up", responseTimeMs: 12, statusCode: 200 });

    await db.update(monitors).set({ isActive: false }).where(eq(monitors.id, m!.id));
    expect(await processCheck(db, m!.id)).toBe(false);
    expect(await processCheck(db, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });
});
