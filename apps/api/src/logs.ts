import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, apiKeys, desc, eq, isNull, logEntries, sql, type Db } from "@upm/db";
import type { IngestLimiter } from "./ingest-limit.js";
import { WINDOWS as CHART_WINDOWS } from "./read.js";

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
 * pages. A bare ISO timestamp is still accepted and means "strictly older than this".
 */
export function encodeCursor(ts: Date, seq: string): string {
  return `${ts.toISOString()}~${seq}`;
}

function parseCursor(raw: string): { ts: Date; seq?: string } | null {
  const m = /^([^~]+)(?:~(\d{1,19}))?$/.exec(raw);
  if (!m) return null;
  const t = Date.parse(m[1]!);
  return Number.isNaN(t) ? null : { ts: new Date(t), seq: m[2] };
}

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

/** Key management and search. Session-authenticated and scoped to the caller's organization. */
export function registerLogReadRoutes(scope: FastifyInstance, db: Db): void {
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

  /** WHERE conditions shared by search and the timeline. Time bounds are added by the caller. */
  function filters(orgId: string, f: { q?: string; service?: string; level?: string }) {
    const parts = [sql`organization_id = ${orgId}`];
    if (f.service) parts.push(sql`service = ${f.service}`);
    if (f.level) parts.push(sql`level = ANY(${textArray(f.level.split(","))}::text[])`);
    if (f.q?.trim()) parts.push(sql`search @@ ${prefixQuery(f.q)}`);
    return parts;
  }

  type Row = { ts: Date; seq: string; service: string; level: Level; message: string; attrs: Record<string, unknown> };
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
      const parts = filters(req.orgId, f);
      parts.push(sql`ts >= ${from}`);
      if (f.to) parts.push(sql`ts <= ${new Date(f.to)}`);
      if (before?.seq) parts.push(sql`(ts < ${before.ts} OR (ts = ${before.ts} AND seq < ${before.seq}))`);
      else if (before) parts.push(sql`ts < ${before.ts}`);
      // Read before the page, so an entry stored while the page is read is above it and the tail picks it up.
      const tail = before ? undefined : await latestSeq(req.orgId);
      const { rows } = await db.execute<Row>(sql`
        SELECT ts, seq, service, level, message, attrs FROM log_entries
        WHERE ${sql.join(parts, sql` AND `)}
        ORDER BY ts DESC, seq DESC LIMIT ${f.limit + 1}`);
      const page = rows.slice(0, f.limit);
      const last = page[page.length - 1];
      return {
        entries: page.map(toEntry),
        nextBefore: rows.length > f.limit && last ? encodeCursor(new Date(last.ts), String(last.seq)) : null,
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
      const cond = sql.join(filters(req.orgId, f), sql` AND `);
      const { rows } = await db.execute<{ t: Date; total: string; errors: string }>(sql`
        WITH b AS (
          SELECT generate_series(
            date_bin(make_interval(secs => ${bucket}), ${since}::timestamptz, TIMESTAMPTZ '2000-01-01'),
            date_bin(make_interval(secs => ${bucket}), now(), TIMESTAMPTZ '2000-01-01'),
            make_interval(secs => ${bucket})) AS t)
        SELECT b.t, count(l.ts) AS total, count(l.ts) FILTER (WHERE l.level IN ('error', 'fatal')) AS errors
        FROM b LEFT JOIN LATERAL (
          SELECT ts, level FROM log_entries
          WHERE ${cond} AND ts >= b.t AND ts < b.t + make_interval(secs => ${bucket})
        ) l ON true
        GROUP BY b.t ORDER BY b.t`);
      const inc = await db.execute<{ id: string; monitor_id: string; name: string; started_at: Date; resolved_at: Date | null }>(sql`
        SELECT i.id, i.monitor_id, m.name, i.started_at, i.resolved_at
        FROM incidents i JOIN monitors m ON m.id = i.monitor_id
        WHERE m.organization_id = ${req.orgId} AND i.started_at <= now() AND (i.resolved_at IS NULL OR i.resolved_at >= ${since})
        ORDER BY i.started_at`);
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
      };
    },
  );
}
