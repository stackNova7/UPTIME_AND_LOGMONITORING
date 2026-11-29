/**
 * Load test for the scheduler and check workers.
 *
 *   DATABASE_URL=... REDIS_URL=... pnpm --filter @upm/worker load-test -- \
 *     --monitors 2000 --interval 30 --duration 90 --workers 1 --concurrency 50 --latency 50 [--burst]
 *
 * Starts a local HTTP target with a fixed response delay, creates N monitors that point at it,
 * runs real worker processes (built dist/main.js, so run `pnpm build` first) against a private
 * queue, then reports throughput, scheduling lag, completeness and worker CPU. Everything runs
 * on one machine, so the numbers describe this machine, not a deployment. The test organization
 * and its monitors are deleted afterwards.
 *
 * Lag is measured per check as (time the target received the request) - (scheduled slot). The
 * nth request for a monitor is matched with its nth stored slot, which holds because no check
 * here fails or retries.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createDb, runMigrations, sql } from "@upm/db";

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
}
const monitors = arg("monitors", 2000);
const interval = arg("interval", 30);
const duration = arg("duration", 90);
const workers = arg("workers", 1);
const concurrency = arg("concurrency", 50);
const latency = arg("latency", 50);
const burst = process.argv.includes("--burst");
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");

// ---- target server: answers after `latency` ms and records when each request arrived ----
const arrivals = new Map<string, number[]>();
const target = http.createServer((req, res) => {
  const id = (req.url ?? "").split("/")[2] ?? "";
  const list = arrivals.get(id) ?? [];
  list.push(Date.now());
  arrivals.set(id, list);
  setTimeout(() => res.end("ok"), latency);
});
await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
const port = (target.address() as { port: number }).port;

const { db, pool } = createDb(databaseUrl);
await runMigrations(pool);
const tag = `load-${Date.now()}`;
const { rows: orgRows } = await db.execute<{ id: string }>(
  sql`INSERT INTO organizations (name, slug) VALUES (${tag}, ${tag}) RETURNING id`,
);
const orgId = orgRows[0]!.id;
const startedAt = Date.now();
await db.execute(sql`
  INSERT INTO monitors (organization_id, name, url, interval_seconds, next_run_at)
  SELECT ${orgId}, 'm' || g, 'http://127.0.0.1:' || ${port} || '/m/' || g, ${interval},
         now() + CASE WHEN ${burst} THEN interval '0' ELSE make_interval(secs => random() * ${interval}) END
  FROM generate_series(1, ${monitors}) g`);
// The target sees the numeric suffix; map it back to monitor ids for the lag join.
const { rows: idRows } = await db.execute<{ id: string; n: string }>(
  sql`SELECT id, substring(name from 2) AS n FROM monitors WHERE organization_id = ${orgId}`,
);
const idToN = new Map(idRows.map((r) => [r.id, r.n]));

// ---- workers ----
const children: ChildProcess[] = [];
for (let i = 0; i < workers; i++) {
  const child = spawn(process.execPath, ["dist/main.js"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, QUEUE_NAME: tag, WORKER_CONCURRENCY: String(concurrency), NODE_ENV: "production" },
    stdio: "ignore",
  });
  children.push(child);
}

const rowsNow = async () =>
  Number((await db.execute<{ n: string }>(sql`
    SELECT count(*) AS n FROM check_results r JOIN monitors m ON m.id = r.monitor_id WHERE m.organization_id = ${orgId}`)).rows[0]!.n);

console.log(`target :${port}  monitors=${monitors} interval=${interval}s workers=${workers}x${concurrency} latency=${latency}ms ${burst ? "burst" : "spread"} duration=${duration}s`);
const samples: { t: number; rows: number }[] = [];
const t0 = Date.now();
while (Date.now() - t0 < duration * 1000) {
  await sleep(5000);
  const rows = await rowsNow();
  samples.push({ t: Math.round((Date.now() - t0) / 1000), rows });
  console.log(`  t=${samples.at(-1)!.t}s rows=${rows}`);
}

// Stop scheduling work, give in-flight checks a moment, then read worker CPU before killing.
await sleep(3000);
const cpuSeconds = children.map((c) => {
  try {
    const stat = readFileSync(`/proc/${c.pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return (Number(stat[11]) + Number(stat[12])) / 100; // utime + stime in clock ticks
  } catch {
    return NaN;
  }
});
for (const c of children) c.kill("SIGTERM");

// ---- results ----
const stored = (await db.execute<{ monitor_id: string; checked_at: Date }>(sql`
  SELECT r.monitor_id, r.checked_at FROM check_results r JOIN monitors m ON m.id = r.monitor_id
  WHERE m.organization_id = ${orgId} ORDER BY r.monitor_id, r.checked_at`)).rows;
const lags: number[] = [];
const perMonitor = new Map<string, number>();
const seen = new Map<string, number>();
for (const row of stored) {
  perMonitor.set(row.monitor_id, (perMonitor.get(row.monitor_id) ?? 0) + 1);
  const n = idToN.get(row.monitor_id)!;
  const k = seen.get(row.monitor_id) ?? 0;
  seen.set(row.monitor_id, k + 1);
  const arrived = arrivals.get(n)?.[k];
  if (arrived !== undefined) lags.push(arrived - new Date(row.checked_at).getTime());
}
lags.sort((a, b) => a - b);
const pct = (p: number) => (lags.length ? lags[Math.min(lags.length - 1, Math.floor(lags.length * p))]! : NaN);
const total = stored.length;
const elapsed = (Date.now() - startedAt) / 1000;
const steady = samples.length > 2 ? (samples.at(-1)!.rows - samples[1]!.rows) / (samples.at(-1)!.t - samples[1]!.t) : NaN;
const offered = burst ? NaN : monitors / interval;
const failed = Number((await db.execute<{ n: string }>(sql`
  SELECT count(*) AS n FROM check_results r JOIN monitors m ON m.id = r.monitor_id
  WHERE m.organization_id = ${orgId} AND r.status <> 'up'`)).rows[0]!.n);

console.log("\nresult");
console.log(`  checks stored      ${total} in ${elapsed.toFixed(0)}s (${failed} not up)`);
console.log(`  offered load       ${Number.isNaN(offered) ? "burst" : offered.toFixed(1) + " checks/s"}`);
console.log(`  steady throughput  ${steady.toFixed(1)} checks/s`);
console.log(`  lag p50/p95/p99/max  ${pct(0.5)}/${pct(0.95)}/${pct(0.99)}/${lags.at(-1)} ms (slot -> request at target)`);
console.log(`  worker CPU         ${cpuSeconds.map((c) => c.toFixed(1) + "s").join(", ")} total over ${elapsed.toFixed(0)}s`);
console.log(`  monitors with 0 checks  ${monitors - perMonitor.size}`);

await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`); // cascades to monitors and results
target.close();
await pool.end();
process.exit(0);
