# Uptime and log monitoring

A self-hosted uptime and log monitor. It checks your websites and ports on a schedule, keeps the history, opens an incident when something stays down, and alerts you on Slack, a webhook or email. Your services can also send it logs, which you search next to the incidents. Built with Node 22, TypeScript, Fastify, BullMQ, Postgres with TimescaleDB, and a Next.js dashboard.

![Monitors list with a pulse tape per monitor](docs/monitors.png)

![Monitor detail with latency percentiles](docs/monitor-detail.png)

## What it does

- HTTP checks (expected status, optional keyword) and TCP port checks, every 30 seconds to 1 hour.
- HTTPS certificate expiry for `https://` monitors: shown on the monitor, flagged in the list when it is close, and alerted 14 days ahead (`CERT_WARN_DAYS`) and again 3 days ahead.
- Incidents with a flap guard: a monitor goes down after N consecutive failures (default 3) and recovers after M passes (default 2), so one blip never pages anyone.
- Alerts through an outbox with retries: Slack, generic webhook, Resend email. Reminders every hour, at most 3 per incident.
- Log ingestion with hashed API keys and a per-organization rate limit, prefix full-text search, filters by service, level and time, a live tail, a timeline that shows log volume with incidents shaded behind it, and alerts when a service's error logs spike.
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
- **Percentiles come from successful checks only**, because a timed-out check has no meaningful latency. For 7 and 30 day charts a Timescale continuous aggregate stores mergeable uddsketches (about 1% error); without TimescaleDB under the Timescale license and its Toolkit, the API falls back to exact queries on raw rows.
- **Live updates use Server-Sent Events**, not WebSocket. The data only flows one way, and SSE works with the cookie session and the Next proxy as is. The dashboard refetches on each event and keeps polling as a fallback.

## Certificates

For every `https://` monitor the worker also reads the certificate the site presents, at most every 6 hours, over a short TLS connection of its own (fetch does not expose it). It reads it with verification off, so an expired or self-signed certificate is still read and reported; whether the site is reachable and trusted stays the check's job.

- The expiry shows on the monitor page (grey, amber inside the warning window, red in the last 3 days or once expired), and the monitors list flags the ones that need attention.
- An alert goes to every active channel when the certificate comes within `CERT_WARN_DAYS` (default 14) of expiring, and once more 3 days before. Each goes out once per certificate, even with several workers, and a renewed certificate starts over. These alerts are about the monitor, not an incident: the site may well be up.
- Changing a monitor's address forgets the old reading, so the new site is read on its next check.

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
- **Rate limit:** each organization may send `LOG_INGEST_LIMIT_PER_MINUTE` entries a minute (default 60,000), counted in Redis so several API instances share one budget. Over the limit, ingest answers `429` with `Retry-After`, and the log client waits that long before retrying. A refused batch does not count against the budget. Without Redis the count is kept per API process; if Redis is unreachable, logs are let through rather than lost.
- **Search** uses a generated `tsvector` column (`simple` configuration, so identifiers and error codes are not stemmed) with a GIN index. Input goes through `websearch_to_tsquery`, so quotes, `or` and `-exclusions` work and odd input is just text, and every word then matches as a prefix: `card_decl` finds `card_declined`, `time` finds `timeout`. A search or level filter first tests the newest 20,000 rows, which answers common terms at once. If fewer than a page match, the term is rare, and its matches are collected through the full-text index (or a small index of warning, error and fatal rows) over windows growing back from the newest entry: 1 hour, 6 hours, 1 day, then the whole range. Left to itself, Postgres walks the time index and tests every row when matches are rare, which took 25 s for a search with no match at 5.4 million rows; see the logs load test below.
- **Paging** uses a `(timestamp, seq)` cursor. `seq` is an ingest sequence number, so entries that share a timestamp (a batch sent without timestamps shares one) are never skipped or shown twice across pages. The timestamp in the cursor keeps Postgres's microseconds, so rows inside one millisecond are not split across a page boundary either.
- **Live tail:** after each stored batch the API publishes a `logs` event on the organization's live stream (at most one a second). The logs page then asks `/api/logs/tail` for entries stored since the newest one it has, by `seq` rather than by timestamp, so an entry that arrives late with an old timestamp still appears in its place. Polling every 15 seconds is the fallback, and a Pause button stops the list from moving while you read.
- **The timeline** counts logs and errors per bucket (15 minutes over 24 hours, 2 hours over 7 days) with the same filters as the search, and returns the incidents in the window. With TimescaleDB, counts without a text search come from `log_counts_15m`, a continuous aggregate per organization, service and level, refreshed every 5 minutes with real-time aggregation on top, so new entries count at once. An entry that arrives with a timestamp in an already refreshed bucket (sent late after an outage, say) appears in the list at once and in the chart at the next refresh. A text search, plain Postgres, or TimescaleDB under the Apache license (which has no continuous aggregates) counts the matching rows in one pass. Clicking a bucket, or moving to it with the arrow keys and pressing Enter, narrows the list to it.
- **Error spikes:** every minute the worker counts each service's error and fatal entries in the last 5 minutes and compares that with the hour before. A spike needs at least `LOG_SPIKE_MIN_ERRORS` errors (default 10) and at least `LOG_SPIKE_FACTOR` times the usual rate (default 5), so a service that always logs a few errors raises no alarm, while a usually quiet service that starts throwing errors does. When one starts, every active channel gets an alert with the counts and the most frequent messages (numbers folded together, so `order 104523` and `order 104524` count as one); when the count has stayed under the threshold for 5 minutes, a "back to normal" alert follows. Errors coming back while it calms down do not alert again. Spikes are listed on the Logs page under the timeline, each with a button that filters the list to that service's errors over the spike. A partial index on error rows (migration 0011) keeps the minute's count to the last hour's errors: 0.7 ms on 1.5 million entries across 200 organizations, against 5 ms without it.
- **Retention:** every hour a worker job removes entries older than `LOG_RETENTION_DAYS` (default 14). With TimescaleDB the table is a hypertable chunked by day, and whole chunks past the cutoff are dropped with `drop_chunks`, which is a metadata operation; only the chunk straddling the cutoff is deleted row by row, in time slices. On plain Postgres everything goes through the sliced delete.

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

### Logs

`pnpm --filter @upm/api log-load-test` (see the header of `apps/api/scripts/log-load-test.ts`) runs the built API as a separate process and measures it over HTTP: concurrent senders posting batches, a burst against a small rate limit, then millions of rows bulk-loaded over 7 days for one organization and every read the logs page makes, timed as the median of 5 warm runs. `--reads-only` times the reads again on data a `--keep` run left behind.

Measured on a Windows laptop with Docker (16 CPUs, 4 GB for Docker) running TimescaleDB 2.32 on Postgres 17, Redis, the API and the load generator together:

| Ingest | Result |
|---|---|
| 8 senders x 200 entries per request, 30 s, rate limit on | 14,675 entries/s (73 requests/s), every accepted entry stored |
| Request latency p50 / p95 / p99 | 92 / 207 / 446 ms |
| Rate limit of 5,000 per minute, 5 s burst | 5,000 accepted, the rest refused with `429` and `Retry-After` |

Reads at 5.4 million rows, before and after the changes in migration 0009 and the two-step search:

| Read (7 days unless noted) | Before | After |
|---|---|---|
| Newest page, 24 h / 7 d | 17 / 17 ms | 20 / 26 ms |
| Page 21 (cursor) | 18 ms | 24 ms |
| `service=checkout` | 12 ms | 27 ms |
| Errors only (2% of rows) | 16 ms | 53 ms |
| `level=fatal`, no match | not measured | 69 ms |
| Search `card_declined` (2% of rows) | 248 ms | 53 ms |
| Search `reconcil` prefix (0.01% of rows) | 1,244 ms | 102 ms |
| Search with no match | 25,002 ms | 90 ms |
| Timeline, 24 h / 7 d | 928 / 29,407 ms | 17 / 17 ms |
| Timeline while searching `card_decl` | 1,204 ms | 246 ms |
| Live tail, nothing new | 31 ms | 12 ms |

What the numbers say:

- All ingest went through one API process (one Node process parsing, validating and inserting each batch in one statement). 14,700 entries/s is about 1.3 billion a day, against 86 million a day that the default rate limit lets one organization send. Whether the API process or the database sets the ceiling was not measured, nor how it scales with more API instances.
- The slow reads all had one cause. To return the newest matches, Postgres walks the time index and tests each row, betting on finding a page of matches early. For a rare term, or one with no match, that means testing every row in range. The two-step search and the warning/error index take the indexes that can answer directly, and the timeline reads a few thousand rollup rows instead of millions of log lines.
- The plain pages got a few milliseconds slower. They now also return each row's timestamp text to the microsecond for the cursor. The figures above were taken on an idle database: right after the migration built its index, every read was 2 to 4 times slower until background work finished.
- The slowest remaining read is a timeline while searching for a common term, which must count each match (about 110,000 here). Cold, with the matching rows not yet in memory, the same reads took up to 4.6 s.
- Loading the 5 million rows with SQL took about 15 minutes, almost all of it maintaining the full-text index. Migration 0009 built its new index on the 5.4 million existing rows in 26 s.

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

To put it on the internet, [DEPLOY.md](DEPLOY.md) covers two ways: a VPS with your own domain and Caddy, or your own computer with a free Tailscale Funnel address and no server or domain (`docker-compose.home.yml`).

## Develop

```bash
pnpm install
pnpm lint && pnpm build && pnpm typecheck
pnpm test
```

With Docker running, `pnpm test` needs no setup: a global setup (`test/databases.ts`) starts a throwaway TimescaleDB (`timescale/timescaledb-ha:pg17`, the image CI and the compose files use) and Redis with [Testcontainers](https://node.testcontainers.org), and removes them when the run ends. Starting them takes about half a minute. To use your own servers instead, set `DATABASE_URL` and `REDIS_URL` (CI does, with its service containers); only a missing one is started. Without Docker, or with `UPM_TEST_CONTAINERS=0`, nothing is started and the integration tests skip, while the unit tests still run.

Run the services separately with `pnpm --filter @upm/api dev`, `pnpm --filter @upm/worker dev` and `pnpm --filter @upm/web dev` (web on port 3001).

On plain Postgres the Timescale migrations leave `check_results` as a regular table and skip the rollups. On TimescaleDB under the Apache license only (Render Postgres and some other managed hosts) the tables still become hypertables, but the rollups are skipped, because continuous aggregates need the Timescale license. The full test suite passes on all three; CI runs on the `timescaledb-ha` image and asserts the hypertable and the rollup exist and agree with the raw data.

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
| `ALLOW_SIGNUP` | api | `true` (default) lets anyone create an account. `false` allows only the first account, so a fresh server can be claimed and is then closed. The production compose file defaults to `false` |
| `LOG_INGEST_LIMIT_PER_MINUTE` | api | Log entries one organization may send per minute (default 60,000; 0 turns it off) |
| `API_URL` | web | Where `/api/*` is proxied. Baked in at build time, so it is a build argument in Docker |
| `RESEND_API_KEY`, `RESEND_FROM` | worker | Email alerts |
| `LOG_RETENTION_DAYS` | worker | How long logs are kept (default 14) |
| `CERT_WARN_DAYS` | worker | First certificate expiry warning this many days ahead (default 14, 1 to 90); the last one comes 3 days ahead |
| `LOG_SPIKE_MIN_ERRORS`, `LOG_SPIKE_FACTOR` | worker | An error spike needs at least this many errors in 5 minutes (default 10; 0 turns spike alerts off) and this many times the usual rate (default 5) |
| `WORKER_ROLE`, `WORKER_CONCURRENCY`, `SCHEDULER_TICK_MS`, `QUEUE_NAME` | worker | Scaling and tuning |

Numeric settings are checked at startup: a value that is not a whole number in range (`SCHEDULER_TICK_MS=1s`, say) stops the process with the variable's name instead of running with `NaN`. On any address other than localhost the API also refuses to start with the example `BETTER_AUTH_SECRET` or one shorter than 32 characters.

## API

All `/api` routes except auth, the health check and the public status page need a session cookie and are scoped to the caller's organization.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/sign-up/email`, `/api/auth/sign-in/email` | Better Auth |
| GET | `/api/me` | Current user and organization |
| GET, POST | `/api/monitors` | HTTP or TCP (`tcp://host:port`) |
| GET, PATCH, DELETE | `/api/monitors/:id` | Other organizations' monitors return 404. A new URL or interval, or a resume, schedules a check right away |
| GET | `/api/monitors/:id/results?limit=` | Newest first |
| GET | `/api/monitors/:id/stats?window=24h\|7d\|30d` | Uptime and p50/p95/p99 |
| GET | `/api/monitors/:id/series?window=` | Bucketed series for charts |
| GET | `/api/overview` | Monitors with last 60 checks, 24h uptime, open incident |
| GET | `/api/incidents?open=&monitorId=` | |
| POST | `/api/incidents/:id/acknowledge` | |
| GET, POST, DELETE | `/api/channels`, `/api/channels/:id` | Slack and webhook URLs must be https. Webhooks receive the alert as JSON: `kind` is `opened`, `reminder` or `resolved` with an `incident`, `cert_expiring` with a `certificate` (`expiresAt`, `daysLeft`, `subject`, `issuer`), or `log_spike` / `log_spike_resolved` with a `service` and a `spike` (`errors`, `peakErrors`, `normalPerWindow`, `windowMinutes`, `samples`) |
| GET, POST, DELETE | `/api/api-keys`, `/api/api-keys/:id` | Create returns the key once; delete revokes |
| POST | `/api/logs` | Ingest. Authenticated by `Authorization: Bearer <API key>`, not by session |
| GET | `/api/logs?q=&service=&level=&from=&to=&before=&limit=` | Search, newest first. `level` is a comma list; `before` is the `nextBefore` cursor of the previous page. The first page also returns `tailAfter` |
| GET | `/api/logs/tail?after=&q=&service=&level=&from=&to=` | Entries stored after the `after` sequence number that match the filters, oldest first, with the next `after` |
| GET | `/api/logs/services`, `/api/logs/timeline?window=24h\|7d` | Filter values; volume per bucket plus the window's incidents and error spikes |
| GET | `/api/stream` | Server-Sent Events: `check` events with live results, `logs` events when new logs are stored |
| GET | `/api/public/status/:slug` | No auth; names and state only |
| GET | `/health` | Liveness of the API process |
| GET | `/api/health` | Public. 200 `{ ok: true }`, or 503 with `reason` `database` or `scheduler` (an active monitor more than 5 minutes overdue). Used by the home watcher in DEPLOY.md |

## Status and limits

Done: the check engine, incidents and alerts, the dashboard, live updates, rollups, log ingestion and search, CI with image builds.

The production compose stack (base file, prod override and Caddy) has been built and run end to end locally with `DOMAIN=localhost`: HTTPS through Caddy, first sign-up allowed and the second refused, a real check stored by the worker, log ingest, prefix search, the paging cursor and a `logs` event on the live stream.

A live instance runs on a home Windows 11 computer behind Tailscale Funnel (`docker-compose.home.yml`), reached over HTTPS from the internet, with sign-ups closed after the owner's account and a real monitor checking. Backup and restore of that stack were tested in Windows PowerShell 5.1.

Not done yet: a deployment on a VPS with its own domain (DEPLOY.md describes it, but it has not been run on a real server).

Known limits of the logs feature:

- The ingest limit uses fixed one-minute windows, so up to twice the limit can get through around a window boundary. It is there to stop a runaway sender, not to meter usage.
- Search matches word prefixes, not substrings in the middle of a word or typos (`declined` finds `card_declined`, `clined` does not).
- Migration 0008 adds the `seq` column with a sequence default, which rewrites `log_entries` once, and migration 0009 builds an index on it (26 s at 5.4 million rows). Both block writes to the table while they run, so on a large existing log table, run them in a quiet moment.
- A timeline while searching a common term counts every match, so it slows as matches grow (246 ms for 110,000 matches warm, seconds cold).
- The logs load test ran on one machine with everything on it, not against a separate database server or under ingest and reads at the same time.
