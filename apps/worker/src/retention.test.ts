import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, logEntries, organizations, runMigrations, sql } from "@upm/db";
import { purgeOldLogs } from "./retention.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("log retention (real Postgres)", () => {
  const { db, pool } = createDb(url ?? "postgres://unused");
  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterAll(() => pool.end());

  it("deletes only entries past the cutoff, across several slices", async () => {
    const slug = `retention-${Date.now()}`;
    const [org] = await db.insert(organizations).values({ name: slug, slug }).returning();
    const day = 24 * 3600_000;
    const row = (ageDays: number, i: number) => ({
      organizationId: org!.id,
      ts: new Date(Date.now() - ageDays * day - i * 1000),
      service: "s",
      level: "info" as const,
      message: `m${i}`,
    });
    await db.insert(logEntries).values([
      ...Array.from({ length: 25 }, (_, i) => row(20, i)),
      ...Array.from({ length: 5 }, (_, i) => row(13, i)),
      ...Array.from({ length: 5 }, (_, i) => row(0, i)),
    ]);

    const hypertable = await db.execute<{ ok: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS ok`);
    // 25 old rows span 25 s, so on a plain table 10 s slices need three passes. On a hypertable
    // their day-chunk lies wholly before the cutoff and is dropped instead.
    const removed = await purgeOldLogs(db, 14, 10);
    if (hypertable.rows[0]?.ok) expect(removed.droppedChunks).toBeGreaterThanOrEqual(1);
    else expect(removed).toEqual({ droppedChunks: 0, deletedRows: 25 });

    const left = await db.execute<{ n: string; oldest: Date }>(sql`
      SELECT count(*) AS n, min(ts) AS oldest FROM log_entries WHERE organization_id = ${org!.id}`);
    // Regression: rows in other chunks must survive even when they share a ctid with a deleted row.
    expect(Number(left.rows[0]!.n)).toBe(10);
    expect(new Date(left.rows[0]!.oldest).getTime()).toBeGreaterThan(Date.now() - 14 * day);
    expect(await purgeOldLogs(db, 14, 10)).toEqual({ droppedChunks: 0, deletedRows: 0 });
  });

  it("deletes the part of a chunk that straddles the cutoff, row by row", async () => {
    const slug = `retention-edge-${Date.now()}`;
    const [org] = await db.insert(organizations).values({ name: slug, slug }).returning();
    // One minute either side of the cutoff: same day-chunk, so it cannot be dropped whole.
    const cutoff = Date.now() - 14 * 24 * 3600_000;
    await db.insert(logEntries).values([
      { organizationId: org!.id, ts: new Date(cutoff - 60_000), service: "s", level: "info", message: "old" },
      { organizationId: org!.id, ts: new Date(cutoff + 60_000), service: "s", level: "info", message: "kept" },
    ]);
    await purgeOldLogs(db, 14);
    const left = await db.execute<{ message: string }>(sql`SELECT message FROM log_entries WHERE organization_id = ${org!.id}`);
    expect(left.rows.map((r) => r.message)).toEqual(["kept"]);
  });
});
