/**
 * Load test for log ingest and search.
 *
 *   pnpm build
 *   DATABASE_URL=... REDIS_URL=... pnpm --filter @upm/api log-load-test -- \
 *     --senders 8 --batch 200 --duration 30 --rows 5000000 [--keep]
 *   DATABASE_URL=... REDIS_URL=... pnpm --filter @upm/api log-load-test -- --reads-only
 *
 * Runs the built API (dist/server.js) as a child process, exactly as it runs in production, and
 * measures it from outside over HTTP:
 *
 *   1. ingest: `senders` concurrent clients post batches of `batch` entries for `duration` seconds,
 *      with the rate limit on (Redis-backed, set high enough never to trigger). Reports accepted
 *      entries per second and request latency.
 *   2. rate limit: the API restarts with a limit of 5,000 entries a minute and one sender posts
 *      as fast as it can for 5 seconds. Reports how much was accepted and how much refused.
 *   3. search: `rows` entries spread over 7 days are bulk-loaded for one organization with SQL,
 *      then every read the logs page makes is timed through the API (median of 5 warm runs).
 *
 * --reads-only skips 1 to 3's loading and times the reads again on the organization a previous
 * --keep run left behind (loading millions of rows takes a while). Before timing, the timeline
 * rollup is brought up to date, as its refresh policy would be on a running server.
 *
 * Everything runs on one machine, so the numbers describe this machine, not a deployment. Point
 * it at a scratch database: the test organization and its logs are deleted at the end (which can
 * take a while after a large load), unless --keep or --reads-only is given.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createDb, runMigrations, sql } from "@upm/db";

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
}
const senders = arg("senders", 8);
const batch = arg("batch", 200);
const duration = arg("duration", 30);
const rows = arg("rows", 2_000_000);
const readsOnly = process.argv.includes("--reads-only");
const keep = readsOnly || process.argv.includes("--keep");
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
if (!databaseUrl || !redisUrl) throw new Error("DATABASE_URL and REDIS_URL are required");

const PORT = 3990;
const base = `http://127.0.0.1:${PORT}`;
const apiDir = fileURLToPath(new URL("..", import.meta.url));
const PASSWORD = "correct-horse-battery";

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : NaN);
const median = (xs: number[]) => pct([...xs].sort((a, b) => a - b), 0.5);
const fmt = (n: number) => Math.round(n).toLocaleString("en");

// ---- the API under test ----
// One secret for every restart, so the session cookie stays valid.
const authSecret = randomBytes(32).toString("hex");
let api: ChildProcess | undefined;
async function startApi(limitPerMinute: number) {
  api = spawn(process.execPath, ["dist/server.js"], {
    cwd: apiDir,
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: "production",
      BETTER_AUTH_SECRET: authSecret,
      BETTER_AUTH_URL: base,
      TRUSTED_ORIGINS: base,
      ALLOW_SIGNUP: "true",
      LOG_INGEST_LIMIT_PER_MINUTE: String(limitPerMinute),
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return;
    await sleep(200);
  }
  throw new Error("API did not start; run `pnpm build` first");
}
async function stopApi() {
  if (!api) return;
  const exited = new Promise((r) => api!.once("exit", r));
  api.kill("SIGTERM");
  await exited;
  api = undefined;
}

async function auth(path: "sign-up" | "sign-in", email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/${path}/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, name: "Load" }),
  });
  if (!res.ok) throw new Error(`${path} failed: HTTP ${res.status}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

// Messages shaped like real service logs: mostly routine, some errors, ids that vary.
const SERVICES = ["api", "web", "worker", "checkout", "auth"];
const ROUTES = ["/api/orders", "/api/users/me", "/checkout", "/api/cart", "/health", "/api/search"];
function entry(i: number) {
  const r = i % 100;
  if (r < 2) return { level: "error", message: `payment failed: card_declined for order ${100000 + (i % 90000)}`, attrs: { order: i, gateway: "stripe" } };
  if (r < 6) return { level: "warn", message: `upstream timeout after 5000ms calling ${ROUTES[i % ROUTES.length]}`, attrs: { attempt: (i % 3) + 1 } };
  return { level: "info", message: `GET ${ROUTES[i % ROUTES.length]} 200 in ${(i % 400) + 3}ms`, attrs: { status: 200, bytes: (i * 37) % 9000 } };
}

const { db, pool } = createDb(databaseUrl);
console.log("migrating (indexes on a large existing table can take a while)...");
const migrateStart = performance.now();
const applied = await runMigrations(pool);
console.log(`  ${applied.length ? applied.join(", ") : "nothing new"} in ${((performance.now() - migrateStart) / 1000).toFixed(0)}s`);

// ---- test organization, reached through a real account and API key ----
let email: string;
let cookie: string;
let orgId: string;
await startApi(readsOnly ? 0 : 100_000_000);
if (readsOnly) {
  const { rows: found } = await db.execute<{ email: string; organization_id: string }>(sql`
    SELECT u.email, m.organization_id FROM users u JOIN memberships m ON m.user_id = u.id
    WHERE u.email LIKE 'load-%@example.com' ORDER BY u.created_at DESC LIMIT 1`);
  if (!found[0]) throw new Error("--reads-only needs the organization a previous --keep run left behind");
  email = found[0].email;
  orgId = found[0].organization_id;
  cookie = await auth("sign-in", email);
} else {
  email = `load-${Date.now()}@example.com`;
  cookie = await auth("sign-up", email);
  orgId = ((await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { organization: { id: string } }).organization.id;
}

async function ingestPhase(key: string) {
  console.log(`\ningest: ${senders} senders x ${batch} entries per request for ${duration}s, rate limit on (Redis)`);
  const latencies: number[] = [];
  const statuses = new Map<number, number>();
  let accepted = 0;
  let counter = 0;
  const until = Date.now() + duration * 1000;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: senders }, async () => {
      while (Date.now() < until) {
        const offset = (counter += batch);
        const t = performance.now();
        const res = await fetch(`${base}/api/logs`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ service: SERVICES[offset % SERVICES.length], logs: Array.from({ length: batch }, (_, k) => entry(offset + k)) }),
        });
        await res.arrayBuffer();
        latencies.push(performance.now() - t);
        statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
        if (res.status === 202) accepted += batch;
      }
    }),
  );
  const seconds = (performance.now() - t0) / 1000;
  latencies.sort((a, b) => a - b);
  const stored = Number((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM log_entries WHERE organization_id = ${orgId}`)).rows[0]!.n);
  const result = {
    entriesPerSecond: accepted / seconds,
    requestsPerSecond: latencies.length / seconds,
    p50: pct(latencies, 0.5),
    p95: pct(latencies, 0.95),
    p99: pct(latencies, 0.99),
    statuses: Object.fromEntries(statuses),
    stored,
    accepted,
  };
  console.log(`  accepted ${fmt(accepted)} entries in ${seconds.toFixed(1)}s = ${fmt(result.entriesPerSecond)} entries/s (${fmt(result.requestsPerSecond)} requests/s)`);
  console.log(`  request latency p50/p95/p99 ${result.p50.toFixed(0)}/${result.p95.toFixed(0)}/${result.p99.toFixed(0)} ms, statuses ${JSON.stringify(result.statuses)}`);
  console.log(`  stored ${fmt(stored)} rows (${stored === accepted ? "matches" : "DOES NOT match"} accepted)`);
  return result;
}

async function rateLimitPhase(key: string, limit: number) {
  await stopApi();
  await startApi(limit);
  // The budget lives in Redis and outlasts the restart, and phase 1 has already spent this
  // minute's. Start at the top of the next window, which also keeps the 5 s burst inside one window.
  console.log(`\nrate limit: waiting ${Math.ceil((60_000 - (Date.now() % 60_000)) / 1000)}s for a fresh one-minute window...`);
  await sleep(60_000 - (Date.now() % 60_000) + 200);
  let accepted = 0;
  let refused = 0;
  let retryAfter = "";
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    const res = await fetch(`${base}/api/logs`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ service: "burst", logs: Array.from({ length: 100 }, (_, k) => entry(k)) }),
    });
    await res.arrayBuffer();
    if (res.status === 202) accepted += 100;
    else if (res.status === 429) {
      refused += 100;
      retryAfter = res.headers.get("retry-after") ?? "";
    }
  }
  console.log(`rate limit ${fmt(limit)}/min: accepted ${fmt(accepted)}, refused ${fmt(refused)} with 429 (last Retry-After ${retryAfter}s)`);
  await stopApi();
  await startApi(0);
  return { limit, accepted, refused };
}

async function loadRows() {
  console.log(`\nsearch: loading ${fmt(rows)} rows over 7 days for one organization...`);
  const loadStart = performance.now();
  const CHUNK = 250_000;
  for (let done = 0; done < rows; done += CHUNK) {
    const n = Math.min(CHUNK, rows - done);
    // Same mix as above. One in 10,000 rows carries a rare token, for a selective search.
    await db.execute(sql`
      INSERT INTO log_entries (organization_id, ts, service, level, message, attrs)
      SELECT ${orgId},
             now() - (random() * interval '7 days'),
             (ARRAY['api','web','worker','checkout','auth'])[1 + (g % 5)],
             CASE WHEN g % 100 < 2 THEN 'error' WHEN g % 100 < 6 THEN 'warn' ELSE 'info' END,
             CASE WHEN g % 10000 = 7 THEN 'ledger mismatch reconciliation_drift on account ' || g
                  WHEN g % 100 < 2 THEN 'payment failed: card_declined for order ' || (100000 + g % 90000)
                  WHEN g % 100 < 6 THEN 'upstream timeout after 5000ms calling /api/' || (ARRAY['orders','users','cart','search'])[1 + (g % 4)]
                  ELSE 'GET /api/' || (ARRAY['orders','users','cart','search','health'])[1 + (g % 5)] || ' 200 in ' || (g % 400 + 3) || 'ms' END,
             jsonb_build_object('n', g)
      FROM generate_series(${done + 1}::int, ${done + n}::int) g`);
    process.stdout.write(`  ${fmt(done + n)}\r`);
  }
  await db.execute(sql`ANALYZE log_entries`);
  console.log(`  loaded in ${((performance.now() - loadStart) / 1000).toFixed(0)}s`);
}

let ingest: Awaited<ReturnType<typeof ingestPhase>> | undefined;
let rateLimit: Awaited<ReturnType<typeof rateLimitPhase>> | undefined;
if (!readsOnly) {
  const key = `upm_${randomBytes(32).toString("base64url")}`;
  await db.execute(sql`
    INSERT INTO api_keys (organization_id, name, prefix, key_hash)
    VALUES (${orgId}, 'load test', ${key.slice(0, 12)}, ${createHash("sha256").update(key).digest("hex")})`);
  ingest = await ingestPhase(key);
  rateLimit = await rateLimitPhase(key, 5000);
  await loadRows();
}

// A running server refreshes the timeline rollup every 5 minutes; do the same before timing.
const rollup = await db.execute<{ ok: boolean }>(sql`SELECT to_regclass('log_counts_15m') IS NOT NULL AS ok`);
if (rollup.rows[0]?.ok) {
  const t = performance.now();
  // Right after the migration the policy's first run may already be refreshing; wait it out.
  for (;;) {
    try {
      await db.execute(sql`CALL refresh_continuous_aggregate('log_counts_15m', now() - interval '8 days', now() - interval '15 minutes')`);
      break;
    } catch (err) {
      if (!String((err as { cause?: Error }).cause?.message ?? err).includes("concurrent refresh")) throw err;
      await sleep(5000);
    }
  }
  console.log(`\ntimeline rollup refreshed in ${((performance.now() - t) / 1000).toFixed(0)}s`);
}
const total = Number((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM log_entries WHERE organization_id = ${orgId}`)).rows[0]!.n);
console.log(`\nreads on ${fmt(total)} rows (median of 5 warm runs):`);

const day = new Date(Date.now() - 24 * 3600_000).toISOString();
const week = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
const firstRes = await fetch(`${base}/api/logs?limit=100&from=${encodeURIComponent(week)}`, { headers: { cookie } });
if (!firstRes.ok) throw new Error(`reading logs failed: HTTP ${firstRes.status}`);
const firstPage = (await firstRes.json()) as { nextBefore: string; tailAfter: string };
let deepCursor = firstPage.nextBefore;
for (let i = 0; i < 20; i++) {
  const p = (await (await fetch(`${base}/api/logs?limit=100&from=${encodeURIComponent(week)}&before=${encodeURIComponent(deepCursor)}`, { headers: { cookie } })).json()) as { nextBefore: string };
  deepCursor = p.nextBefore;
}

const q = (s: string) => encodeURIComponent(s);
const reads: [string, string][] = [
  ["newest page, 24 h", `/api/logs?limit=100&from=${q(day)}`],
  ["newest page, 7 d", `/api/logs?limit=100&from=${q(week)}`],
  ["page 21, 7 d", `/api/logs?limit=100&from=${q(week)}&before=${q(deepCursor)}`],
  ["service=checkout, 7 d", `/api/logs?limit=100&service=checkout&from=${q(week)}`],
  ["errors only (2% of rows), 7 d", `/api/logs?limit=100&level=error,fatal&from=${q(week)}`],
  ["level=fatal (no match), 7 d", `/api/logs?limit=100&level=fatal&from=${q(week)}`],
  ["search 'card_declined' (2% of rows), 7 d", `/api/logs?limit=100&q=card_declined&from=${q(week)}`],
  ["search 'reconcil' prefix (0.01%), 7 d", `/api/logs?limit=100&q=reconcil&from=${q(week)}`],
  ["search 'reconcil' prefix, 24 h", `/api/logs?limit=100&q=reconcil&from=${q(day)}`],
  ["search 'zzzz' (no match), 7 d", `/api/logs?limit=100&q=zzzz&from=${q(week)}`],
  ["timeline, 24 h", `/api/logs/timeline?window=24h`],
  ["timeline, 7 d", `/api/logs/timeline?window=7d`],
  ["timeline errors only, 7 d", `/api/logs/timeline?window=7d&level=error,fatal`],
  ["timeline 'card_decl', 7 d", `/api/logs/timeline?window=7d&q=card_decl`],
  ["timeline 'reconcil', 7 d", `/api/logs/timeline?window=7d&q=reconcil`],
  ["services", `/api/logs/services`],
  ["tail, nothing new", `/api/logs/tail?after=${firstPage.tailAfter}&from=${q(week)}`],
];
const results: { name: string; ms: number; status: number }[] = [];
for (const [name, path] of reads) {
  const times: number[] = [];
  let status = 0;
  for (let i = 0; i < 6; i++) {
    const t = performance.now();
    const res = await fetch(`${base}${path}`, { headers: { cookie } });
    await res.arrayBuffer();
    status = res.status;
    if (i > 0) times.push(performance.now() - t); // the first run warms the cache
  }
  results.push({ name, ms: median(times), status });
  console.log(`  ${name.padEnd(44)} ${median(times).toFixed(0).padStart(6)} ms${status === 200 ? "" : `  HTTP ${status}`}`);
}

console.log("\nJSON", JSON.stringify({ senders, batch, duration, rows: total, ingest, rateLimit, reads: results }));

await stopApi();
if (!keep) {
  console.log("\ncleaning up (deleting the test organization and its logs)...");
  await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
  await db.execute(sql`DELETE FROM users WHERE email = ${email}`);
}
await pool.end();
process.exit(0);
