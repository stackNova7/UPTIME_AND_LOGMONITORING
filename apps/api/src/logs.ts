import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, apiKeys, desc, eq, isNull, LOG_SPIKE_WINDOW_MINUTES, logEntries, sql, type Db, type LogSpikeSample, type SQL } from "@upm/db";
import type { IngestLimiter } from "./ingest-limit.js";
import { WINDOWS as CHART_WINDOWS, hasRelation } from "./read.js";

const LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;
type Level = (typeof LEVELS)[number];

const MAX_BATCH = 500;
const MAX_MESSAGE = 8192;
const MAX_ATTRS = 8192; // bytes of JSON
const MAX_FUTURE_MS = 5 * 60_000;

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** `upm_` plus 256 random bits. The prefix shown in the UI is the first 12 characters. */
export function generateKey(): { key: string; prefix: string } {
  const key = `upm_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 12) };
}

/** Postgres text[] literal for ANY(...); drizzle would otherwise spread a JS array into separate params. */
const textArray = (values: string[]) => `{${values.map((v) => `"${v.replace(/(["\\])/g, "\\$1")}"`).join(",")}}`;

// The timeline offers the dashboard's day and week windows, with the same bucket sizes.
const WINDOWS = { "24h": CHART_WINDOWS["24h"], "7d": CHART_WINDOWS["7d"] } as const;

const filterProps = {
  q: { type: "string", maxLength: 200 },
  service: { type: "string", maxLength: 100 },
  level: { type: "string", pattern: "^(debug|info|warn|error|fatal)(,(debug|info|warn|error|fatal))*$" },
} as const;

/**
 * Page cursor: `<ISO timestamp>~<seq>`. (ts, seq) is a total order, so entries that share a
 * timestamp (a batch sent without timestamps shares one) are never skipped or repeated across
 * pages. The timestamp keeps Postgres's microseconds (TS_TEXT below): a JavaScript Date rounds to
 * the millisecond, and rows inside that millisecond would fall between two pages.
 * A bare ISO timestamp is still accepted and means "strictly older than this".
 */
export function encodeCursor(tsText: string, seq: string): string {
  return `${tsText}~${seq}`;
}

/** `text` goes to Postgres as written (it was checked to parse), so no precision is lost. */
function parseCursor(raw: string): { ts: Date; text: string; seq?: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))(?:~(\d{1,19}))?$/.exec(raw);
  if (!m) return null;
  const t = Date.parse(m[1]!);
  return Number.isNaN(t) ? null : { ts: new Date(t), text: m[1]!, seq: m[2] };
}

/** A row's timestamp as UTC ISO text with all six fractional digits, for cursors. */
const tsText = (col: string) => sql.raw(`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts_text`);

/**
 * Turns search input into a prefix query: every word matches as a prefix, so `card_decl` finds
 * `card_declined` and `time` finds `timeout`. websearch_to_tsquery still does the parsing, so
 * quotes, `or` and `-exclusions` keep working and odd input stays plain text; the regex only adds
 * `:*` to each quoted lexeme in its output (lexemes are single-quoted with quotes doubled inside).
 */
const prefixQuery = (q: string) =>
  sql`to_tsquery('simple', regexp_replace(websearch_to_tsquery('simple', ${q})::text, '''((?:[^'']|'''')+)''', '''\\1'':*', 'g'))`;

/** Coalesces live notifications so a busy sender produces at most one event per organization per second. */
function createLogNotifier(publish: (orgId: string) => void, ms = 1000) {
  const last = new Map<string, number>();
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const fire = (orgId: string) => {
    last.set(orgId, Date.now());
    pending.delete(orgId);
    publish(orgId);
  };
  return {
    notify(orgId: string) {
      if (pending.has(orgId)) return;
      const wait = (last.get(orgId) ?? 0) + ms - Date.now();
      if (wait <= 0) return fire(orgId);
      const t = setTimeout(() => fire(orgId), wait);
      t.unref?.();
      pending.set(orgId, t);
    },
    close() {
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
    },
  };
}

export interface LogIngestOptions {
  limiter: IngestLimiter;
  /** Publishes a live event to the organization's stream. Absent when Redis is not configured. */
  publish?: (orgId: string, event: { type: "logs" }) => Promise<unknown>;
}

/** Ingest endpoint. Authenticated by API key, not by session, so it lives outside the session scope. */
export function registerLogIngestRoutes(app: FastifyInstance, db: Db, opts: LogIngestOptions): void {
  const notifier = opts.publish
    ? createLogNotifier((orgId) => {
        opts.publish!(orgId, { type: "logs" }).catch((err: unknown) => app.log.warn({ err }, "live publish failed"));
      })
    : undefined;
  app.addHook("onClose", async () => notifier?.close());

  app.post(
    "/api/logs",
    {
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: {
          type: "object",
          required: ["logs"],
          additionalProperties: false,
          properties: {
            service: { type: "string", minLength: 1, maxLength: 100 },
            logs: {
              type: "array",
              minItems: 1,
              maxItems: MAX_BATCH,
              items: {
                type: "object",
                required: ["message"],
                additionalProperties: false,
                properties: {
                  timestamp: { type: "string", format: "date-time" },
                  service: { type: "string", minLength: 1, maxLength: 100 },
                  level: { type: "string", enum: [...LEVELS] },
                  message: { type: "string", minLength: 1, maxLength: MAX_MESSAGE },
                  attrs: { type: "object" },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const header = req.headers.authorization ?? "";
      const key = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      const [found] = key
        ? await db
            .select({ id: apiKeys.id, organizationId: apiKeys.organizationId, lastUsedAt: apiKeys.lastUsedAt })
            .from(apiKeys)
            .where(and(eq(apiKeys.keyHash, hashKey(key)), isNull(apiKeys.revokedAt)))
        : [];
      if (!found) return reply.status(401).send({ error: "invalid or revoked API key" });

      const body = req.body as {
        service?: string;
        logs: { timestamp?: string; service?: string; level?: Level; message: string; attrs?: Record<string, unknown> }[];
      };
      const now = Date.now();
      const rows: (typeof logEntries.$inferInsert)[] = [];
      for (const [i, l] of body.logs.entries()) {
        const service = l.service ?? body.service;
        if (!service) return reply.status(400).send({ error: `logs[${i}] has no service and the batch has none` });
        const attrs = l.attrs ?? {};
        if (JSON.stringify(attrs).length > MAX_ATTRS) {
          return reply.status(400).send({ error: `logs[${i}].attrs is larger than ${MAX_ATTRS} bytes` });
        }
        const t = l.timestamp ? Date.parse(l.timestamp) : now;
        // A clock that runs far ahead would otherwise pin entries to the top of every search.
        rows.push({
          organizationId: found.organizationId,
          ts: new Date(Number.isNaN(t) ? now : Math.min(t, now + MAX_FUTURE_MS)),
          service,
          level: l.level ?? "info",
          message: l.message,
          attrs,
        });
      }
      // Checked after validation, so a malformed batch does not use up the budget.
      const allowed = await opts.limiter.take(found.organizationId, rows.length);
      if (!allowed.ok) {
        return reply
          .status(429)
          .header("retry-after", String(allowed.retryAfterSeconds))
          .send({ error: `log ingest limit reached for this organization; retry in ${allowed.retryAfterSeconds} s` });
      }
      await db.insert(logEntries).values(rows);
      // Touch at most once a minute so a busy key does not turn every batch into two writes.
      if (!found.lastUsedAt || now - found.lastUsedAt.getTime() > 60_000) {
        await db.update(apiKeys).set({ lastUsedAt: new Date(now) }).where(eq(apiKeys.id, found.id));
      }
      notifier?.notify(found.organizationId);
      return reply.status(202).send({ accepted: rows.length });
    },
  );
}

export interface LogReadOptions {
  /**
   * How many of the newest rows a filtered search tests before it turns to the indexes. Common
   * terms are answered within them; rare ones go to the full-text or level index. Default 20,000.
   */
  recentScanRows?: number;
}

/** Key management and search. Session-authenticated and scoped to the caller's organization. */
export function registerLogReadRoutes(scope: FastifyInstance, db: Db, opts: LogReadOptions = {}): void {
  const recentScanRows = opts.recentScanRows ?? 20_000;
  const idParams = { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } as const;

  scope.get("/api/api-keys", async (req) =>
    db
      .select({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt })
      .from(apiKeys)
      .where(and(eq(apiKeys.organizationId, req.orgId), isNull(apiKeys.revokedAt)))
      .orderBy(desc(apiKeys.createdAt)),
  );

  scope.post(
    "/api/api-keys",
    { schema: { body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 100 } } } } },
    async (req, reply) => {
      const { name } = req.body as { name: string };
      const { key, prefix } = generateKey();
      const [row] = await db
        .insert(apiKeys)
        .values({ organizationId: req.orgId, name, prefix, keyHash: hashKey(key) })
        .returning({ id: apiKeys.id, name: apiKeys.name, prefix: apiKeys.prefix, createdAt: apiKeys.createdAt });
      // The only time the full key is ever returned; only its hash is stored.
      return reply.status(201).send({ ...row, key });
    },
  );

  scope.delete("/api/api-keys/:id", { schema: { params: idParams } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const revoked = await db
      .update(apiKeys)
      .set({ revokedAt: new Date() })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.organizationId, req.orgId), isNull(apiKeys.revokedAt)))
      .returning({ id: apiKeys.id });
    return revoked.length ? reply.status(204).send() : reply.status(404).send({ error: "not found" });
  });

  /**
   * WHERE conditions shared by search, tail and the timeline, in two groups. `indexed`
   * (organization, service) is served in time order by the (organization[, service], ts) indexes;
   * `selective` (level, text) is not, see searchPage. Time bounds are added by the caller.
   */
  function filterGroups(orgId: string, f: { q?: string; service?: string; level?: string }) {
    const indexed: SQL[] = [sql`organization_id = ${orgId}`];
    if (f.service) indexed.push(sql`service = ${f.service}`);
    const selective: SQL[] = [];
    if (f.level) selective.push(sql`level = ANY(${textArray(f.level.split(","))}::text[])`);
    if (f.q?.trim()) selective.push(sql`search @@ ${prefixQuery(f.q)}`);
    return { indexed, selective };
  }
  function filters(orgId: string, f: { q?: string; service?: string; level?: string }): SQL[] {
    const { indexed, selective } = filterGroups(orgId, f);
    return [...indexed, ...selective];
  }
  const all = (parts: SQL[]) => sql.join(parts, sql` AND `);

  type Row = { ts: Date; ts_text: string; seq: string; service: string; level: Level; message: string; attrs: Record<string, unknown> };
  const COLUMNS = sql.raw("ts, seq, service, level, message, attrs");

  /**
   * The newest `take` rows, newest first, matching `base` (indexed filters, time range, cursor)
   * and `selective`.
   *
   * With no selective filter, walking the (organization, ts) index newest first is ideal. With
   * one, Postgres still walks that index and tests each row, betting it meets enough matches
   * early. When matches are rare it tests every row in range: 25 to 39 s for a search with no
   * match at 5.4 million rows. So a selective search runs in two steps:
   *
   *   1. Test only the newest `recentScanRows` rows. Common terms and levels are answered here,
   *      and so is every search on an organization with fewer rows than that in range.
   *   2. Otherwise matches are rare near the top. Collect them through the full-text index (or
   *      the warn/error/fatal index) instead, over windows growing back from the upper bound:
   *      1 hour, 6 hours, 1 day, then the whole range, stopping at the first window that holds
   *      enough. The windows keep a term that is rare now but was common last week from reading
   *      every old match. MATERIALIZED stops the planner from turning step 2 back into a walk.
   */
  async function searchPage(orgId: string, base: SQL[], selective: SQL[], take: number, from: Date, upper: Date): Promise<Row[]> {
    if (!selective.length) {
      const { rows } = await db.execute<Row>(sql`
        SELECT ${COLUMNS}, ${tsText("ts")} FROM log_entries WHERE ${all(base)}
        ORDER BY ts DESC, seq DESC LIMIT ${take}`);
      return rows;
    }

    const step1 = await db.execute<{ scanned: string; hits: Row[] | null }>(sql`
      WITH recent AS MATERIALIZED (
        SELECT ${COLUMNS}, search, ${tsText("ts")} FROM log_entries WHERE ${all(base)}
        ORDER BY ts DESC, seq DESC LIMIT ${recentScanRows})
      SELECT (SELECT count(*) FROM recent) AS scanned,
             (SELECT json_agg(h) FROM (
                SELECT ${COLUMNS}, ts_text FROM recent WHERE ${all(selective)}
                ORDER BY ts DESC, seq DESC LIMIT ${take}) h) AS hits`);
    const { scanned, hits } = step1.rows[0]!;
    // Enough matches, or every row in range was tested: either way this is the answer.
    if ((hits?.length ?? 0) >= take || Number(scanned) < recentScanRows) return hits ?? [];

    const hour = 3600_000;
    const starts = [1, 6, 24].map((h) => new Date(upper.getTime() - h * hour)).filter((t) => t > from);
    for (const start of [...starts, from]) {
      const { rows } = await db.execute<Row>(sql`
        WITH m AS MATERIALIZED (
          SELECT ts, seq FROM log_entries WHERE ${all([...base, ...selective])} AND ts >= ${start}),
        top AS (SELECT ts, seq FROM m ORDER BY ts DESC, seq DESC LIMIT ${take})
        SELECT l.ts, l.seq, l.service, l.level, l.message, l.attrs, ${tsText("l.ts")}
        FROM top JOIN log_entries l ON l.organization_id = ${orgId} AND l.ts = top.ts AND l.seq = top.seq
        ORDER BY l.ts DESC, l.seq DESC`);
      if (rows.length >= take || start === from) return rows;
    }
    return [];
  }
  const toEntry = (r: Row) => ({ id: String(r.seq), ts: new Date(r.ts).toISOString(), service: r.service, level: r.level, message: r.message, attrs: r.attrs });
  const windowProps = { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" } } as const;

  /** Highest seq the organization has right now. Anything ingested later is above it. */
  async function latestSeq(orgId: string): Promise<string> {
    const { rows } = await db.execute<{ seq: string | null }>(sql`SELECT max(seq) AS seq FROM log_entries WHERE organization_id = ${orgId}`);
    return String(rows[0]?.seq ?? "0");
  }

  scope.get(
    "/api/logs",
    {
      schema: {
        querystring: {
          type: "object",
          properties: {
            ...filterProps,
            ...windowProps,
            before: { type: "string", maxLength: 64 },
            limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
          },
        },
      },
    },
    async (req, reply) => {
      const f = req.query as { q?: string; service?: string; level?: string; from?: string; to?: string; before?: string; limit: number };
      const before = f.before ? parseCursor(f.before) : undefined;
      if (before === null) return reply.status(400).send({ error: "before must be a cursor from nextBefore or an ISO timestamp" });
      const from = f.from ? new Date(f.from) : new Date(Date.now() - 24 * 3600_000);
      const { indexed, selective } = filterGroups(req.orgId, f);
      const base = [...indexed, sql`ts >= ${from}`];
      if (f.to) base.push(sql`ts <= ${new Date(f.to)}`);
      if (before?.seq) base.push(sql`(ts < ${before.text}::timestamptz OR (ts = ${before.text}::timestamptz AND seq < ${before.seq}))`);
      else if (before) base.push(sql`ts < ${before.text}::timestamptz`);
      // Read before the page, so an entry stored while the page is read is above it and the tail picks it up.
      const tail = before ? undefined : await latestSeq(req.orgId);
      const upper = new Date(Math.min(Date.now(), before?.ts.getTime() ?? Infinity, f.to ? Date.parse(f.to) : Infinity));
      const rows = await searchPage(req.orgId, base, selective, f.limit + 1, from, upper);
      const page = rows.slice(0, f.limit);
      const last = page[page.length - 1];
      return {
        entries: page.map(toEntry),
        nextBefore: rows.length > f.limit && last ? encodeCursor(last.ts_text, String(last.seq)) : null,
        // Only on the first page: where /api/logs/tail should start.
        ...(tail !== undefined ? { tailAfter: tail } : {}),
      };
    },
  );

  /**
   * Live tail: entries stored after `after` (a seq from tailAfter or a previous tail call) that
   * match the filters, oldest first. `after` in the response is where the next call starts. It
   * moves past entries that did not match, so a quiet filter on a busy organization does not
   * rescan the same rows on every call.
   */
  const TAIL_LIMIT = 200;
  scope.get(
    "/api/logs/tail",
    {
      schema: {
        querystring: {
          type: "object",
          required: ["after"],
          properties: { ...filterProps, ...windowProps, after: { type: "string", pattern: "^\\d{1,19}$" } },
        },
      },
    },
    async (req) => {
      const f = req.query as { q?: string; service?: string; level?: string; from?: string; to?: string; after: string };
      const upTo = await latestSeq(req.orgId);
      const parts = filters(req.orgId, f);
      parts.push(sql`seq > ${f.after}`, sql`seq <= ${upTo}`);
      if (f.from) parts.push(sql`ts >= ${new Date(f.from)}`);
      if (f.to) parts.push(sql`ts <= ${new Date(f.to)}`);
      const { rows } = await db.execute<Row>(sql`
        SELECT ts, seq, service, level, message, attrs FROM log_entries
        WHERE ${sql.join(parts, sql` AND `)}
        ORDER BY seq LIMIT ${TAIL_LIMIT}`);
      const more = rows.length === TAIL_LIMIT;
      const after = more ? String(rows[rows.length - 1]!.seq) : BigInt(upTo) > BigInt(f.after) ? upTo : f.after;
      return { entries: rows.map(toEntry), after, more };
    },
  );

  scope.get("/api/logs/services", async (req) => {
    const { rows } = await db.execute<{ service: string }>(sql`
      SELECT DISTINCT service FROM log_entries
      WHERE organization_id = ${req.orgId} AND ts >= now() - interval '7 days'
      ORDER BY service LIMIT 100`);
    return rows.map((r) => r.service);
  });

  /** Log volume per bucket next to the incidents in the same window: the "what happened around the outage" view. */
  scope.get(
    "/api/logs/timeline",
    {
      schema: {
        querystring: {
          type: "object",
          properties: { ...filterProps, window: { type: "string", enum: Object.keys(WINDOWS), default: "24h" } },
        },
      },
    },
    async (req) => {
      const f = req.query as { q?: string; service?: string; level?: string; window: keyof typeof WINDOWS };
      const { ms, bucketSeconds } = WINDOWS[f.window];
      const since = new Date(Date.now() - ms);
      const bucket = sql.raw(String(bucketSeconds)); // from the WINDOWS table, never user input
      const bin = (col: SQL) => sql`date_bin(make_interval(secs => ${bucket}), ${col}, TIMESTAMPTZ '2000-01-01')`;
      const first = bin(sql`${since}::timestamptz`);
      // Without a text search, counts come from the 15-minute rollup (migration 0009): a few
      // thousand rows instead of every log line in the window, which took 29 s for 7 days at 5.4
      // million rows. A text search has to look at the lines themselves, in one pass.
      const fromRollup = !f.q?.trim() && (await hasRelation(db, "log_counts_15m"));
      const counts = fromRollup
        ? sql`
          SELECT ${bin(sql`bucket`)} AS t, sum(n) AS total, sum(n) FILTER (WHERE level IN ('error', 'fatal')) AS errors
          FROM log_counts_15m WHERE ${all(filters(req.orgId, f))} AND bucket >= ${first}
          GROUP BY 1`
        : sql`
          SELECT ${bin(sql`ts`)} AS t, count(*) AS total, count(*) FILTER (WHERE level IN ('error', 'fatal')) AS errors
          FROM log_entries WHERE ${all(filters(req.orgId, f))} AND ts >= ${first}
          GROUP BY 1`;
      const { rows } = await db.execute<{ t: Date; total: string | null; errors: string | null }>(sql`
        WITH b AS (SELECT generate_series(${first}, ${bin(sql`now()`)}, make_interval(secs => ${bucket})) AS t),
        c AS (${counts})
        SELECT b.t, coalesce(c.total, 0) AS total, coalesce(c.errors, 0) AS errors
        FROM b LEFT JOIN c ON c.t = b.t
        ORDER BY b.t`);
      const inc = await db.execute<{ id: string; monitor_id: string; name: string; started_at: Date; resolved_at: Date | null }>(sql`
        SELECT i.id, i.monitor_id, m.name, i.started_at, i.resolved_at
        FROM incidents i JOIN monitors m ON m.id = i.monitor_id
        WHERE m.organization_id = ${req.orgId} AND i.started_at <= now() AND (i.resolved_at IS NULL OR i.resolved_at >= ${since})
        ORDER BY i.started_at`);
      // Error spikes in the window (apps/worker/src/spikes.ts), newest first; for one service when
      // the list is filtered to it.
      const spikes = await db.execute<{
        id: string;
        service: string;
        started_at: Date;
        resolved_at: Date | null;
        errors_at_start: number;
        peak_errors: number;
        baseline_per_window: number;
        samples: LogSpikeSample[];
      }>(sql`
        SELECT id, service, started_at, resolved_at, errors_at_start, peak_errors, baseline_per_window, samples
        FROM log_spikes
        WHERE organization_id = ${req.orgId} AND started_at <= now() AND (resolved_at IS NULL OR resolved_at >= ${since})
          ${f.service ? sql`AND service = ${f.service}` : sql``}
        ORDER BY started_at DESC LIMIT 50`);
      return {
        window: f.window,
        bucketSeconds,
        buckets: rows.map((r) => ({ t: new Date(r.t).toISOString(), total: Number(r.total), errors: Number(r.errors) })),
        incidents: inc.rows.map((r) => ({
          id: r.id,
          monitorId: r.monitor_id,
          monitorName: r.name,
          startedAt: new Date(r.started_at).toISOString(),
          resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
        })),
        spikes: spikes.rows.map((r) => ({
          id: r.id,
          service: r.service,
          startedAt: new Date(r.started_at).toISOString(),
          resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
          windowMinutes: LOG_SPIKE_WINDOW_MINUTES,
          errors: Number(r.errors_at_start),
          peakErrors: Number(r.peak_errors),
          normalPerWindow: Number(r.baseline_per_window),
          samples: r.samples,
        })),
      };
    },
  );
}
