import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "./index.js";

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d("migrations (real Postgres)", () => {
  const { pool } = createDb(url ?? "postgres://unused");
  beforeAll(async () => {
    await runMigrations(pool);
  });
  afterAll(() => pool.end());

  it("create the rollups only where continuous aggregates are allowed", async () => {
    const { rows } = await pool.query<{ ext: boolean; license: string | null; checks: boolean; logs: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS ext,
             current_setting('timescaledb.license', true) AS license,
             to_regclass('check_stats_15m') IS NOT NULL AS checks,
             to_regclass('log_counts_15m') IS NOT NULL AS logs`);
    const r = rows[0]!;
    // Plain Postgres and Apache-only TimescaleDB (Render and similar hosts) have no continuous
    // aggregates; the API then counts raw rows. Only the Timescale license gets the rollups.
    const allowed = r.ext && r.license === "timescale";
    expect(r.logs).toBe(allowed);
    if (!allowed) expect(r.checks).toBe(false);
  });

  it("run again without changes", async () => {
    expect(await runMigrations(pool)).toEqual([]);
  });
});
