# Uptime and log monitoring

Self-hosted uptime monitoring built with Node 22, TypeScript, Fastify, BullMQ and Postgres with TimescaleDB.

Status: Phase 1 (walking skeleton). A monitor created through the API is scheduled, checked by a worker, stored in a hypertable and readable through JSON.

## Architecture

```
API (Fastify + Better Auth) ──► Postgres (monitors, check_results hypertable)
                                   ▲        │
        Scheduler (DB-driven) ─────┘        │ due monitors, FOR UPDATE SKIP LOCKED
              │                             │
              ▼                             │
        BullMQ queue (Redis) ──► Check workers ──► check_results
```

- **Scheduler** finds monitors whose `next_run_at` has passed, enqueues one job per `(monitor, slot)` with a deterministic job id, and advances `next_run_at` in the same transaction. It never performs a check.
- **Workers** run the HTTP check with a hard timeout and write the result. They scale horizontally.
- Editing or deleting a monitor only changes its row, so there is no queue cleanup.

## Layout

| Path | Purpose |
|---|---|
| `apps/api` | Fastify server, Better Auth, monitor CRUD, results endpoint |
| `apps/worker` | Scheduler and check workers (`WORKER_ROLE=all\|scheduler\|worker`) |
| `packages/db` | Drizzle schema, forward-only SQL migrations, migration runner |

## Run locally

```bash
cp .env.example .env        # set BETTER_AUTH_SECRET
docker compose up --build   # postgres, redis, api, worker; migrations run on start
```

```bash
# sign up (creates your organization), then create a monitor
curl -c jar -H 'origin: http://localhost:3000' -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"a-long-password","name":"Me"}' \
  localhost:3000/api/auth/sign-up/email
curl -b jar -H 'content-type: application/json' \
  -d '{"name":"example","url":"https://example.com","intervalSeconds":30}' \
  localhost:3000/api/monitors
curl -b jar localhost:3000/api/monitors/<id>/results
```

## Develop

```bash
pnpm install
pnpm lint && pnpm build && pnpm typecheck
DATABASE_URL=postgres://upm:upm@localhost:5432/upm pnpm test   # integration tests need Postgres
```

Without `DATABASE_URL` the integration tests are skipped. On plain Postgres (no TimescaleDB) the migration leaves `check_results` as a regular table; CI runs against the Timescale image and asserts it is a hypertable.

## API

| Method | Path | Notes |
|---|---|---|
| POST | `/api/auth/sign-up/email`, `/api/auth/sign-in/email` | Better Auth, cookie sessions |
| GET, POST | `/api/monitors` | Scoped to the caller's organization |
| GET, PATCH, DELETE | `/api/monitors/:id` | 404 for other organizations' monitors |
| GET | `/api/monitors/:id/results?limit=` | Newest first |
| GET | `/health` | |

Design decisions are recorded in the project's `claude/phase-0-decisions.md`.
