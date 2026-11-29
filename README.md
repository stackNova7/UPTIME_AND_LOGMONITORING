# Uptime and log monitoring

A self-hosted uptime and log monitor. It checks your websites and ports on a schedule, keeps the history, opens an incident when something stays down, and alerts you on Slack, a webhook or email. Your services can also send it logs, which you search next to the incidents. Built with Node 22, TypeScript, Fastify, BullMQ, Postgres with TimescaleDB, and a Next.js dashboard.

![Monitors list with a pulse tape per monitor](docs/monitors.png)

![Monitor detail with latency percentiles](docs/monitor-detail.png)

## What it does

- HTTP checks (expected status, optional keyword) and TCP port checks, every 30 seconds to 1 hour.
- Incidents with a flap guard: a monitor goes down after N consecutive failures (default 3) and recovers after M passes (default 2), so one blip never pages anyone.
- Alerts through an outbox with retries: Slack, generic webhook, Resend email. Reminders every hour, at most 3 per incident.
- Log ingestion with hashed API keys, full-text search, filters by service, level and time, and a timeline that shows log volume with incidents shaded behind it.
- Dashboard with live updates, uptime, p50/p95/p99 latency, 24 hour / 7 day / 30 day charts (each with a table view), and a public status page that shows names and state only, never addresses.

## Architecture

```mermaid
flowchart LR
  Web[Next.js dashboard] -->|/api proxy, cookie session| API
  API[API: Fastify + Better Auth] --> PG[(Postgres + TimescaleDB)]
  Sched[Scheduler] -->|due monitors, FOR UPDATE SKIP LOCKED| PG
  Sched -->|one job per monitor and slot| Q[(BullMQ on Redis)]
  Q --> Workers[Check workers]
  Workers -->|insert, ON CONFLICT DO NOTHING| PG
  Workers -->|incident state machine| PG
  Workers -->|publish live:orgId| Redis[(Redis pub/sub)]
  Apps[Your services] -->|"POST /api/logs, API key"| API
  Outbox[Notification dispatcher] -->|pending rows, SKIP LOCKED| PG
  Outbox --> Slack & Webhook & Email
  API -->|Server-Sent Events| Web
  Redis --> API
```

The decisions worth knowing about:

- **The database is the scheduler.** Each monitor has a `next_run_at`. A tick selects due rows with `FOR UPDATE SKIP LOCKED`, enqueues one BullMQ job per `(monitor, slot)` with a deterministic job id, and advances `next_run_at` in the same transaction. Several schedulers can run at once without double-scheduling, and editing or deleting a monitor needs no queue cleanup.
- **Results are idempotent.** `check_results.checked_at` is the scheduled slot, not the time the check finished, and `(monitor_id, checked_at)` is unique. A retried or crash-recovered job inserts nothing the second time, and only a newly stored result feeds the incident state machine, so a failure is never counted twice. A test SIGKILLs a real worker mid-check to prove it.
- **One deadline per check.** A single abort signal covers connect, every redirect hop (followed by hand, max 5) and reading the body. Failures are classified (`timeout`, `dns`, `connection_refused`, `tls`, `keyword_missing`, ...) so incidents carry a real cause.
- **Incident state is serialised per monitor.** The monitor row is locked `FOR UPDATE` while the outcome is applied, and a partial unique index allows only one open incident per monitor.
- **Percentiles come from successful checks only**, because a timed-out check has no meaningful latency. For 7 and 30 day charts a Timescale continuous aggregate stores mergeable uddsketches (about 1% error); without TimescaleDB and its Toolkit the API falls back to exact queries on raw rows.
- **Live updates use Server-Sent Events**, not WebSocket. The data only flows one way, and SSE works with the cookie session and the Next proxy as is. The dashboard refetches on each event and keeps polling as a fallback.

## Logs

Create a key on the **API keys** page, then send logs from anywhere:

```bash
curl -X POST http://localhost:3001/api/logs \
  -H "authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"service":"web","logs":[{"level":"error","message":"payment failed","attrs":{"order":4411}}]}'
```

Or from Node with the client in `packages/log-client`, which batches, retries in order with backoff, bounds its buffer, and never throws into your code:

```ts
import { createLogger } from "@upm/log-client";

const log = createLogger({ apiKey: process.env.UPTIME_KEY!, url: "https://uptime.example.com", service: "web" });
log.info("server started", { port: 3000 });
log.error("payment failed", { order: 4411 });
await log.close(); // flush before the process exits
```

How it works:

- **Keys are shown once and stored as SHA-256 hashes.** Keys are 256 random bits, so a fast hash is enough and ingest needs a cheap lookup on every request. A key can only write logs for its organization. Revoking one takes effect on the next request.
- **Ingest** takes up to 500 entries per request (message up to 8 KB, attrs up to 8 KB of JSON). A request is stored whole or rejected whole. Timestamps more than 5 minutes in the future are clamped, so a wrong clock cannot pin entries to the top of every search.
- **Search** uses a generated `tsvector` column (`simple` configuration, so identifiers and error codes are not stemmed) with a GIN index, and `websearch_to_tsquery`, so quotes, `or` and `-exclusions` work and odd input is just text. Results page with a timestamp cursor.
- **The timeline** counts logs and errors per bucket (15 minutes over 24 hours, 2 hours over 7 days) with the same filters as the search, and returns the incidents in the window. Clicking a bucket narrows the list to it.
- **Retention:** a worker job deletes entries older than `LOG_RETENTION_DAYS` (default 14) in batches, every hour. With TimescaleDB the table is a hypertable chunked by day.

## Load test

`pnpm --filter @upm/worker load-test` (see the header of `apps/worker/scripts/load-test.ts`) starts a local HTTP target that answers after 50 ms, creates N monitors pointing at it, runs real worker processes for 90 seconds, and reports throughput, scheduling lag, completeness and worker CPU. Lag is measured per check as the time the target received the request minus the scheduled slot.

Measured on a 2 vCPU / 8 GB sandbox that also ran Postgres 16 (plain, no TimescaleDB), Redis, the target and the load generator, so treat these as a floor, not a capacity claim:

| Monitors (30 s interval) | Workers x concurrency | Offered | Sustained | Lag p50 / p95 / max | Worker CPU |
|---|---|---|---|---|---|
| 2,000 | 1 x 50 | 67 checks/s | 67 checks/s | 0.53 / 0.97 / 1.5 s | 13 s over 93 s |
| 6,000 | 1 x 100 | 200 checks/s | 200 checks/s | 1.31 / 1.65 / 1.8 s | 27 s over 93 s |
| 6,000 | 3 x 100 | 200 checks/s | 202 checks/s | 0.56 / 0.85 / 2.3 s | 14 to 16 s per worker |

Every monitor was checked in every run, and the stored count matched the expected count, so nothing was dropped or scheduled twice, including with three schedulers running at once.

What the numbers say:

- The lag floor is the scheduler tick. A check becomes due at a random moment and is picked up on the next 1 second tick, so about 0.5 s of p50 lag is by design. Lower `SCHEDULER_TICK_MS` to trade database polling for less lag.
- One scheduler tops out around 200 enqueues per second (a batch of 200 per tick). The 200 checks/s single-worker run sits right on that ceiling, which is why its lag climbed to 1.3 s. Three schedulers brought it back to 0.56 s, so the limit moves with the number of workers or the batch size, not with the database.
- Not measured: Timescale-specific write behaviour, a remote Postgres, real internet latency, or anything past 6,000 monitors.

## Run it

```bash
cp .env.example .env        # set BETTER_AUTH_SECRET to a long random string
docker compose up --build   # postgres, redis, api, worker, web; migrations run on start
```

Open http://localhost:3001, create an account, and add a monitor. The account creates your organization.

Want something to look at first? With the stack running:

```bash
API_URL=http://localhost:3000 SEED_ORIGIN=http://localhost:3001 \
DATABASE_URL=postgres://upm:upm@localhost:5432/upm \
  pnpm --filter @upm/db seed:demo
```

That creates `demo@example.com` (password `correct-horse-battery`) with five monitors, 30 days of history, one open and one resolved incident, two channels, a week of logs with error bursts that line up with both incidents, and a demo API key (printed once). The demo monitors point at example addresses, so their next check is pushed a day out and the worker will not overwrite the demo history with real DNS failures. Re-run with `--reset` to replace it.

To send email alerts, set `RESEND_API_KEY` and `RESEND_FROM`. Slack and webhook channels need nothing extra.

## Develop

```bash
pnpm install
pnpm lint && pnpm build && pnpm typecheck
DATABASE_URL=postgres://upm:upm@localhost:5432/upm REDIS_URL=redis://localhost:6379 pnpm test
```

Run the services separately with `pnpm --filter @upm/api dev`, `pnpm --filter @upm/worker dev` and `pnpm --filter @upm/web dev` (web on port 3001).

Without `DATABASE_URL` and `REDIS_URL` the integration tests are skipped. On plain Postgres the Timescale migrations leave `check_results` as a regular table and skip the rollup; CI runs on the `timescaledb-ha` image and asserts the hypertable and the rollup exist and agree with the raw data.

### Layout

| Path | Purpose |
|---|---|
| `apps/api` | Fastify server, Better Auth, monitors, incidents, channels, stats, live stream |
| `apps/worker` | Scheduler, check workers, incident state machine, notification dispatcher (`WORKER_ROLE=all\|scheduler\|worker`) |
| `apps/web` | Next.js dashboard and public status page |
| `packages/db` | Drizzle schema, forward-only SQL migrations, migration runner, demo seed |
| `packages/log-client` | Dependency-free Node client for sending logs |

### Configuration

| Variable | Used by | Purpose |
|---|---|---|
| `DATABASE_URL`, `REDIS_URL` | api, worker | Connections |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` | api | Session signing and the public origin |
| `TRUSTED_ORIGINS` | api | Origins allowed to sign in (the web origin) |
| `API_URL` | web | Where `/api/*` is proxied. Baked in at build time, so it is a build argument in Docker |
| `RESEND_API_KEY`, `RESEND_FROM` | worker | Email alerts |
| `LOG_RETENTION_DAYS` | worker | How long logs are kept (default 14) |
| `WORKER_ROLE`, `WORKER_CONCURRENCY`, `SCHEDULER_TICK_MS`, `QUEUE_NAME` | worker | Scaling and tuning |

## API

All `/api` routes except auth, the health check and the public status page need a session cookie and are scoped to the caller's organization.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/sign-up/email`, `/api/auth/sign-in/email` | Better Auth |
| GET | `/api/me` | Current user and organization |
| GET, POST | `/api/monitors` | HTTP or TCP (`tcp://host:port`) |
| GET, PATCH, DELETE | `/api/monitors/:id` | Other organizations' monitors return 404 |
| GET | `/api/monitors/:id/results?limit=` | Newest first |
| GET | `/api/monitors/:id/stats?window=24h\|7d\|30d` | Uptime and p50/p95/p99 |
| GET | `/api/monitors/:id/series?window=` | Bucketed series for charts |
| GET | `/api/overview` | Monitors with last 60 checks, 24h uptime, open incident |
| GET | `/api/incidents?open=&monitorId=` | |
| POST | `/api/incidents/:id/acknowledge` | |
| GET, POST, DELETE | `/api/channels`, `/api/channels/:id` | Slack and webhook URLs must be https |
| GET, POST, DELETE | `/api/api-keys`, `/api/api-keys/:id` | Create returns the key once; delete revokes |
| POST | `/api/logs` | Ingest. Authenticated by `Authorization: Bearer <API key>`, not by session |
| GET | `/api/logs?q=&service=&level=&from=&to=&before=&limit=` | Search, newest first. `level` is a comma list |
| GET | `/api/logs/services`, `/api/logs/timeline?window=24h\|7d` | Filter values; volume per bucket plus incidents |
| GET | `/api/stream` | Server-Sent Events with live check results |
| GET | `/api/public/status/:slug` | No auth; names and state only |
| GET | `/health` | |

## Status and limits

Done: the check engine, incidents and alerts, the dashboard, live updates, rollups, log ingestion and search, CI with image builds.

Not done yet: a deployed instance. `docker compose up` has been built in CI but not run end to end, and tests use service containers rather than Testcontainers.

Known limits of the logs feature:

- No rate limiting or per-organization quota on ingest; the only bounds are 500 entries and 2 MB per request.
- Search matches whole words, not substrings or typos (`card_decl` will not find `card_declined`), and there is no live tail: the list refreshes every 15 seconds.
- Retention is a batched `DELETE`, not `drop_chunks`, which is simpler and works without TimescaleDB but is slower on very large tables.
- The timeline chart is mouse-driven; keyboard and screen-reader users get the same numbers from its table view.
- Logs were exercised end to end with the demo data and tests, not under load: the load test above covers checks only.
