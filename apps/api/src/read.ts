import type { FastifyInstance } from "fastify";
import { and, desc, eq, incidents, inArray, monitors, organizations, sql, type Db } from "@upm/db";

/**
 * Read-side queries for the dashboard and status page. Most run over check_results; 7 and 30 day
 * series read the TimescaleDB continuous aggregate when it exists (see hasRelation).
 */

export const WINDOWS = {
  "24h": { ms: 24 * 3600_000, bucketSeconds: 15 * 60 },
  "7d": { ms: 7 * 24 * 3600_000, bucketSeconds: 2 * 3600 },
  "30d": { ms: 30 * 24 * 3600_000, bucketSeconds: 8 * 3600 },
} as const;
export type WindowKey = keyof typeof WINDOWS;

const TICKS = 60;

/** Postgres array literal for uuid[] (drizzle would otherwise spread a JS array into separate params). */
const uuidArray = (ids: string[]) => `{${ids.join(",")}}`;

export interface Tick {
  at: string;
  status: "up" | "down";
  ms: number | null;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const pct = (up: number, down: number): number | null => (up + down === 0 ? null : Math.round((up / (up + down)) * 10000) / 100);
const round = (v: unknown): number | null => (num(v) === null ? null : Math.round(Number(v)));

/** Uptime over [since, now] for many monitors. Down checks count against uptime. */
async function uptimeByMonitor(db: Db, ids: string[], since: Date): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (!ids.length) return out;
  const rows = await db.execute<{ monitor_id: string; up: string; down: string }>(sql`
    SELECT monitor_id,
           count(*) FILTER (WHERE status = 'up') AS up,
           count(*) FILTER (WHERE status = 'down') AS down
    FROM check_results
    WHERE monitor_id = ANY(${uuidArray(ids)}::uuid[]) AND checked_at >= ${since}
    GROUP BY monitor_id`);
  for (const r of rows.rows) out.set(r.monitor_id, pct(Number(r.up), Number(r.down)));
  return out;
}

/** The last TICKS results per monitor, oldest first. Bounded to 7 days so chunk pruning applies. */
async function recentTicks(db: Db, ids: string[]): Promise<Map<string, Tick[]>> {
  const out = new Map<string, Tick[]>();
  if (!ids.length) return out;
  const rows = await db.execute<{ monitor_id: string; checked_at: Date; status: "up" | "down"; response_time_ms: number | null }>(sql`
    SELECT monitor_id, checked_at, status, response_time_ms FROM (
      SELECT monitor_id, checked_at, status, response_time_ms,
             row_number() OVER (PARTITION BY monitor_id ORDER BY checked_at DESC) AS rn
      FROM check_results
      WHERE monitor_id = ANY(${uuidArray(ids)}::uuid[]) AND checked_at >= now() - interval '7 days'
    ) t WHERE rn <= ${TICKS}
    ORDER BY monitor_id, checked_at ASC`);
  for (const r of rows.rows) {
    const list = out.get(r.monitor_id) ?? [];
    list.push({ at: new Date(r.checked_at).toISOString(), status: r.status, ms: r.response_time_ms });
    out.set(r.monitor_id, list);
  }
  return out;
}

async function openIncidentIds(db: Db, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = await db
    .select({ id: incidents.id, monitorId: incidents.monitorId })
    .from(incidents)
    .where(and(inArray(incidents.monitorId, ids), sql`${incidents.resolvedAt} IS NULL`));
  for (const r of rows) out.set(r.monitorId, r.id);
  return out;
}

export function registerReadRoutes(scope: FastifyInstance, db: Db): void {
  // One call for the monitors list: monitor, state, 24h uptime, last 60 checks, open incident.
  scope.get("/api/overview", async (req) => {
    const list = await db.select().from(monitors).where(eq(monitors.organizationId, req.orgId)).orderBy(desc(monitors.createdAt));
    const ids = list.map((m) => m.id);
    const [uptime, ticks, open] = await Promise.all([
      uptimeByMonitor(db, ids, new Date(Date.now() - WINDOWS["24h"].ms)),
      recentTicks(db, ids),
      openIncidentIds(db, ids),
    ]);
    return {
      monitors: list.map((m) => {
        const t = ticks.get(m.id) ?? [];
        const last = t[t.length - 1];
        return {
          ...m,
          uptime24h: uptime.get(m.id) ?? null,
          lastCheckedAt: last?.at ?? null,
          lastResponseMs: last?.ms ?? null,
          openIncidentId: open.get(m.id) ?? null,
          ticks: t,
        };
      }),
    };
  });

  const monitorParams = {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", format: "uuid" } },
  } as const;
  const windowQuery = {
    type: "object",
    properties: { window: { type: "string", enum: Object.keys(WINDOWS), default: "24h" } },
  } as const;

  async function owned(id: string, orgId: string) {
    const [m] = await db
      .select({ id: monitors.id })
      .from(monitors)
      .where(and(eq(monitors.id, id), eq(monitors.organizationId, orgId)));
    return !!m;
  }

  // Uptime and latency percentiles. Percentiles use successful checks only: a timeout's duration is
  // the configured limit, not a latency, and would drag p99 to the timeout value.
  scope.get("/api/monitors/:id/stats", { schema: { params: monitorParams, querystring: windowQuery } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { window } = req.query as { window: WindowKey };
    if (!(await owned(id, req.orgId))) return reply.status(404).send({ error: "not found" });
    const since = new Date(Date.now() - WINDOWS[window].ms);
    const { rows } = await db.execute<Record<string, string | null>>(sql`
      SELECT count(*) FILTER (WHERE status = 'up') AS up,
             count(*) FILTER (WHERE status = 'down') AS down,
             percentile_cont(0.50) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p95,
             percentile_cont(0.99) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p99
      FROM check_results WHERE monitor_id = ${id} AND checked_at >= ${since}`);
    const r = rows[0] ?? {};
    const up = Number(r.up ?? 0);
    const down = Number(r.down ?? 0);
    return { window, checks: up + down, up, down, uptime: pct(up, down), p50: round(r.p50), p95: round(r.p95), p99: round(r.p99) };
  });

  // Latency percentiles per time bucket, plus how many checks failed in each bucket.
  scope.get("/api/monitors/:id/series", { schema: { params: monitorParams, querystring: windowQuery } }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const { window } = req.query as { window: WindowKey };
    if (!(await owned(id, req.orgId))) return reply.status(404).send({ error: "not found" });
    const { ms, bucketSeconds } = WINDOWS[window];
    const since = new Date(Date.now() - ms);
    const bucket = sql.raw(String(bucketSeconds)); // from the WINDOWS table, never user input
    type Row = Record<string, string | Date | null>;
    const fromRaw = () =>
      db.execute<Row>(sql`
      SELECT date_bin(make_interval(secs => ${bucket}), checked_at, TIMESTAMPTZ '2000-01-01') AS bucket,
             count(*) FILTER (WHERE status = 'up') AS up,
             count(*) FILTER (WHERE status = 'down') AS down,
             percentile_cont(0.50) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p50,
             percentile_cont(0.95) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p95,
             percentile_cont(0.99) WITHIN GROUP (ORDER BY response_time_ms) FILTER (WHERE status = 'up') AS p99
      FROM check_results WHERE monitor_id = ${id} AND checked_at >= ${since}
      GROUP BY 1 ORDER BY 1`);
    // 15-minute rollup with merged latency sketches (migration 0005). Percentiles are approximate
    // (about 1% relative error); the raw path above is exact. Absent without TimescaleDB + Toolkit.
    const fromRollup = () =>
      db.execute<Row>(sql`
      SELECT time_bucket(make_interval(secs => ${bucket}), bucket) AS bucket,
             sum(up) AS up, sum(down) AS down,
             approx_percentile(0.50, rollup(latency)) AS p50,
             approx_percentile(0.95, rollup(latency)) AS p95,
             approx_percentile(0.99, rollup(latency)) AS p99
      FROM check_stats_15m WHERE monitor_id = ${id} AND bucket >= ${since}
      GROUP BY 1 ORDER BY 1`);
    const useRollup = window !== "24h" && (await hasRelation(db, "check_stats_15m"));
    const { rows } = await (useRollup ? fromRollup().catch(() => fromRaw()) : fromRaw());
    return {
      window,
      bucketSeconds,
      points: rows.map((r) => ({
        t: new Date(r.bucket as Date).toISOString(),
        up: Number(r.up),
        down: Number(r.down),
        p50: round(r.p50),
        p95: round(r.p95),
        p99: round(r.p99),
      })),
    };
  });
}

const relationProbes = new Map<string, Promise<boolean>>();
/**
 * True once the named table or view exists (the TimescaleDB rollups are created only when the
 * extension is there). A positive answer is cached; a negative one is rechecked after a minute.
 */
export function hasRelation(db: Db, name: "check_stats_15m" | "log_counts_15m"): Promise<boolean> {
  let probe = relationProbes.get(name);
  if (!probe) {
    probe = db
      .execute<{ ok: boolean }>(sql`SELECT to_regclass(${name}) IS NOT NULL AS ok`)
      .then((r) => {
        const ok = Boolean(r.rows[0]?.ok);
        if (!ok) setTimeout(() => relationProbes.delete(name), 60_000).unref();
        return ok;
      })
      .catch(() => {
        relationProbes.delete(name);
        return false;
      });
    relationProbes.set(name, probe);
  }
  return probe;
}

/** Public status page data. No authentication; exposes names and state only, never URLs. */
export function registerPublicRoutes(app: FastifyInstance, db: Db): void {
  app.get(
    "/api/public/status/:slug",
    { schema: { params: { type: "object", required: ["slug"], properties: { slug: { type: "string", maxLength: 100 } } } } },
    async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const [org] = await db.select().from(organizations).where(eq(organizations.slug, slug));
      if (!org) return reply.status(404).send({ error: "not found" });
      const list = await db
        .select()
        .from(monitors)
        .where(and(eq(monitors.organizationId, org.id), eq(monitors.isPublic, true), eq(monitors.isActive, true)))
        .orderBy(monitors.name);
      const ids = list.map((m) => m.id);
      const [uptime, ticks] = await Promise.all([
        uptimeByMonitor(db, ids, new Date(Date.now() - WINDOWS["30d"].ms)),
        recentTicks(db, ids),
      ]);
      const recent = ids.length
        ? await db
            .select({ id: incidents.id, monitorId: incidents.monitorId, startedAt: incidents.startedAt, resolvedAt: incidents.resolvedAt })
            .from(incidents)
            .where(and(inArray(incidents.monitorId, ids), sql`${incidents.startedAt} >= now() - interval '30 days'`))
            .orderBy(desc(incidents.startedAt))
            .limit(20)
        : [];
      const names = new Map(list.map((m) => [m.id, m.name]));
      const down = list.filter((m) => m.state === "down").length;
      return {
        organization: { name: org.name, slug: org.slug },
        overall: down === 0 ? "operational" : down === list.length ? "outage" : "partial",
        monitors: list.map((m) => ({
          id: m.id,
          name: m.name,
          state: m.state,
          uptime30d: uptime.get(m.id) ?? null,
          ticks: (ticks.get(m.id) ?? []).map((t) => ({ at: t.at, status: t.status, ms: t.ms })),
        })),
        incidents: recent.map((i) => ({
          id: i.id,
          monitor: names.get(i.monitorId) ?? "",
          startedAt: i.startedAt.toISOString(),
          resolvedAt: i.resolvedAt?.toISOString() ?? null,
        })),
      };
    },
  );
}
