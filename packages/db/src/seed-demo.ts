/**
 * Fills a running stack with demo data: a demo account, five monitors with 30 days of history,
 * one open and one resolved incident, and two notification channels.
 *
 *   API_URL=http://localhost:3000 DATABASE_URL=... pnpm --filter @upm/db seed:demo [--reset]
 *
 * The account is created through the API (Better Auth hashes the password); history is written
 * with SQL because 190k rows would take forever over HTTP. Logs get a week of ordinary traffic and
 * error bursts that line up with the two incidents. Demo monitors point at example
 * addresses, so their next check is pushed a day out: the worker will not replace the demo
 * history with real DNS failures. Re-running needs --reset, which deletes the org's monitors.
 */
import { createDb } from "./index.js";
import { sql } from "drizzle-orm";

const apiUrl = process.env.API_URL ?? "http://localhost:3000";
const origin = process.env.SEED_ORIGIN ?? apiUrl;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const email = process.env.DEMO_EMAIL ?? "demo@example.com";
const password = process.env.DEMO_PASSWORD ?? "correct-horse-battery";
const reset = process.argv.includes("--reset");

async function authenticate(): Promise<string> {
  const headers = { origin, "content-type": "application/json" };
  let res = await fetch(`${apiUrl}/api/auth/sign-up/email`, { method: "POST", headers, body: JSON.stringify({ email, password, name: "Deepak" }) });
  if (!res.ok) res = await fetch(`${apiUrl}/api/auth/sign-in/email`, { method: "POST", headers, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`could not sign up or sign in ${email}: HTTP ${res.status}`);
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

const cookie = await authenticate();
const me = await fetch(`${apiUrl}/api/me`, { headers: { cookie } });
if (!me.ok) throw new Error(`/api/me failed: HTTP ${me.status}`);
const orgId = ((await me.json()) as { organization: { id: string } }).organization.id;

const { db, pool } = createDb(databaseUrl);
try {
  const existing = (await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM monitors WHERE organization_id = ${orgId}`)).rows[0]!.n;
  if (Number(existing) > 0) {
    if (!reset) throw new Error(`${email} already has ${existing} monitors; pass --reset to replace them`);
    await db.execute(sql`DELETE FROM monitors WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM notification_channels WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM log_entries WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM api_keys WHERE organization_id = ${orgId}`);
  }

  const demo = [
    { name: "Checkout", url: "https://shop.example.com/checkout", type: "http", every: 60, base: 260, isPublic: true, active: true },
    { name: "Marketing site", url: "https://example.com", type: "http", every: 30, base: 150, isPublic: true, active: true },
    { name: "Postgres primary", url: "tcp://db.internal:5432", type: "tcp", every: 300, base: 7, isPublic: true, active: true },
    { name: "Public API", url: "https://api.example.com/health", type: "http", every: 60, base: 120, isPublic: true, active: true },
    { name: "Docs", url: "https://docs.example.com", type: "http", every: 300, base: 330, isPublic: false, active: false },
  ] as const;

  const ids: Record<string, string> = {};
  for (const m of demo) {
    const { rows } = await db.execute<{ id: string }>(sql`
      INSERT INTO monitors (organization_id, name, url, type, interval_seconds, is_public, is_active, next_run_at)
      VALUES (${orgId}, ${m.name}, ${m.url}, ${m.type}, ${m.every}, ${m.isPublic}, ${m.active}, now() + interval '1 day')
      RETURNING id`);
    const id = rows[0]!.id;
    ids[m.name] = id;
    // Latency wobbles around the base with occasional 3x spikes; a handful of random failures.
    await db.execute(sql`
      INSERT INTO check_results (monitor_id, checked_at, status, response_time_ms, status_code, error)
      SELECT ${id}, t,
             CASE WHEN r < 0.0004 THEN 'down' ELSE 'up' END,
             CASE WHEN r < 0.0004 THEN NULL ELSE (${m.base} * (0.8 + random() * 0.5) * CASE WHEN random() < 0.03 THEN 3 ELSE 1 END)::int END,
             CASE WHEN r < 0.0004 THEN 503 ELSE 200 END,
             CASE WHEN r < 0.0004 THEN 'Returned 503, expected 200' END
      FROM (SELECT t, random() AS r FROM generate_series(now() - interval '30 days', now() - interval '1 second', make_interval(secs => ${m.every})) t) s`);
  }

  // Checkout: failing for the last few minutes, incident open.
  const checkout = ids["Checkout"]!;
  await db.execute(sql`
    UPDATE check_results SET status = 'down', response_time_ms = 380, status_code = 503, error = 'Returned 503, expected 200'
    WHERE monitor_id = ${checkout} AND checked_at > now() - interval '6 minutes'`);
  await db.execute(sql`UPDATE monitors SET state = 'down', consecutive_failures = 6 WHERE id = ${checkout}`);
  await db.execute(sql`INSERT INTO incidents (monitor_id, started_at, cause, notification_count) VALUES (${checkout}, now() - interval '5 minutes', 'Returned 503, expected 200', 1)`);

  // Public API: a 14-minute outage two days ago, resolved.
  const api = ids["Public API"]!;
  await db.execute(sql`
    UPDATE check_results SET status = 'down', response_time_ms = NULL, status_code = 500, error = 'Returned 500, expected 200'
    WHERE monitor_id = ${api} AND checked_at BETWEEN now() - interval '2 days' AND now() - interval '2 days' + interval '14 minutes'`);
  await db.execute(sql`
    INSERT INTO incidents (monitor_id, started_at, resolved_at, cause, notification_count)
    VALUES (${api}, now() - interval '2 days', now() - interval '2 days' + interval '14 minutes', 'Returned 500, expected 200', 2)`);

  await db.execute(sql`
    INSERT INTO notification_channels (organization_id, type, name, config) VALUES
      (${orgId}, 'slack', '#ops-alerts', ${JSON.stringify({ url: "https://hooks.slack.com/services/T000/B000/DEMO" })}::jsonb),
      (${orgId}, 'webhook', 'PagerDuty bridge', ${JSON.stringify({ url: "https://example.com/hooks/uptime" })}::jsonb)`);

  // Logs: steady traffic from three services, then error bursts during both incidents.
  await db.execute(sql`
    INSERT INTO log_entries (organization_id, ts, service, level, message, attrs)
    SELECT ${orgId}, t, svc,
           CASE WHEN r < 0.80 THEN 'info' WHEN r < 0.93 THEN 'debug' WHEN r < 0.985 THEN 'warn' ELSE 'error' END,
           CASE WHEN r < 0.80 THEN (array['GET /health 200','order created','cache warmed','user signed in','job completed','GET /api/overview 200'])[1 + floor(m * 6)::int]
                WHEN r < 0.93 THEN (array['rendered /checkout','session refreshed','config reloaded'])[1 + floor(m * 3)::int]
                WHEN r < 0.985 THEN (array['slow query took 1200ms','retrying upstream request','queue depth high'])[1 + floor(m * 3)::int]
                ELSE (array['connection reset by peer','request failed with status 502','database connection pool exhausted'])[1 + floor(m * 3)::int] END,
           jsonb_build_object('requestId', substr(md5(random()::text), 1, 12), 'durationMs', (random() * 400)::int)
    FROM (SELECT t, (array['api','web','worker'])[1 + floor(random() * 3)::int] AS svc, random() AS r, random() AS m
          FROM generate_series(now() - interval '7 days', now(), interval '45 seconds') t) s`);
  await db.execute(sql`
    INSERT INTO log_entries (organization_id, ts, service, level, message, attrs)
    SELECT ${orgId}, t, 'checkout',
           CASE WHEN random() < 0.1 THEN 'fatal' ELSE 'error' END,
           (array['payment failed: card_declined for order ' || (4000 + (random() * 900)::int), 'upstream timeout after 5000ms calling payments', 'Returned 503 from payments gateway'])[1 + floor(random() * 3)::int],
           jsonb_build_object('order', 4000 + (random() * 900)::int, 'region', 'ap-south-1')
    FROM generate_series(now() - interval '12 minutes', now(), interval '3 seconds') t`);
  await db.execute(sql`
    INSERT INTO log_entries (organization_id, ts, service, level, message, attrs)
    SELECT ${orgId}, t, 'api', 'error', 'health check handler failed: database connection pool exhausted', jsonb_build_object('pool', 'primary')
    FROM generate_series(now() - interval '2 days' - interval '2 minutes', now() - interval '2 days' + interval '14 minutes', interval '2 seconds') t`);

  const keyRes = await fetch(`${apiUrl}/api/api-keys`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ name: "Demo ingest key" }) });
  const demoKey = keyRes.ok ? ((await keyRes.json()) as { key: string }).key : undefined;

  const slug = (await db.execute<{ slug: string }>(sql`SELECT slug FROM organizations WHERE id = ${orgId}`)).rows[0]!.slug;
  const logCount = (await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM log_entries WHERE organization_id = ${orgId}`)).rows[0]!.n;
  console.log(`Seeded ${demo.length} monitors for ${email} and ${logCount} log entries (password: ${password}).`);
  console.log(`Public status page: /status/${slug}`);
  if (demoKey) console.log(`Demo API key (shown once): ${demoKey}`);
} finally {
  await pool.end();
}
