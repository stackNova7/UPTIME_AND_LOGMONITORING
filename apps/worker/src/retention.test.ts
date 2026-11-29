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

    const removed = await purgeOldLogs(db, 14, 10); // 25 old rows span 25 s, so 10 s slices need three passes
    expect(removed).toBe(25);
    const left = await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM log_entries WHERE organization_id = ${org!.id}`);
    expect(Number(left.rows[0]!.n)).toBe(10);
    expect(await purgeOldLogs(db, 14, 10)).toBe(0);
    // Regression: rows in other chunks must survive even when they share a ctid with a deleted row.
    expect(Number(left.rows[0]!.n)).toBe(10);
  });
});
