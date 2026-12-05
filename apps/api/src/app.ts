import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import {
  and,
  checkResults,
  desc,
  eq,
  incidents,
  inArray,
  memberships,
  monitors,
  organizations,
  notificationChannels,
  sql,
  type Db,
} from "@upm/db";
import type { Auth } from "./auth.js";
import { registerPublicRoutes, registerReadRoutes } from "./read.js";
import { registerLiveRoutes } from "./live.js";
import { registerLogIngestRoutes, registerLogReadRoutes } from "./logs.js";
import { createIngestLimiter } from "./ingest-limit.js";
import { Redis } from "ioredis";

declare module "fastify" {
  interface FastifyRequest {
    orgId: string;
    userId: string;
  }
}

const monitorBody = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 200 },
    type: { type: "string", enum: ["http", "tcp"] },
    url: { type: "string", pattern: "^(https?|tcp)://[^\\s]+$" },
    intervalSeconds: { type: "integer", minimum: 30, maximum: 3600 },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
    expectedStatus: { type: "integer", minimum: 100, maximum: 599 },
    keyword: { type: ["string", "null"], maxLength: 500 },
    headers: { type: "object", additionalProperties: { type: "string" } },
    isActive: { type: "boolean" },
    isPublic: { type: "boolean" },
    failureThreshold: { type: "integer", minimum: 1, maximum: 20 },
    recoveryThreshold: { type: "integer", minimum: 1, maximum: 20 },
  },
} as const;

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", format: "uuid" } },
} as const;

/** Why a type/url pair is invalid, or null when it is fine. Shared by create and update. */
function targetProblem(type: "http" | "tcp", url: string): string | null {
  if ((type === "tcp") !== url.startsWith("tcp://")) {
    return "tcp monitors need a tcp://host:port url, http monitors an http(s):// url";
  }
  if (type === "tcp" && !/^tcp:\/\/[^/:]+:\d{1,5}$/.test(url)) return "tcp url must look like tcp://host:port";
  return null;
}

export interface AppOptions {
  redisUrl?: string;
  /** Log entries an organization may send per minute; 0 turns the limit off. Default 60,000. */
  logIngestPerMinute?: number;
  /** Newest rows a filtered log search tests before using the indexes (tests set it low). */
  logSearchScanRows?: number;
}

export function buildApp(db: Db, auth: Auth, opts: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });

  // One shared connection for commands (rate limit counters, publishing live events). It fails fast
  // instead of queueing while Redis is down, so ingest never waits on it.
  const redis = opts.redisUrl ? new Redis(opts.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false }) : undefined;
  redis?.on("error", () => {});
  app.addHook("onClose", async () => redis?.disconnect());

  app.get("/health", async () => ({ ok: true }));

  /**
   * End-to-end health for an outside watcher (DEPLOY.md, .github/workflows/home-watch.yml).
   * Public, and it says only "ok" or which part failed. It sits under /api so the web app proxies
   * it: a 200 from the public address means the tunnel, the web app, the API and the database all
   * answer. "scheduler" means an active monitor is more than 5 minutes overdue, so the worker has
   * stopped scheduling checks and nothing is being watched.
   */
  app.get("/api/health", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    let overdue: boolean;
    try {
      const { rows } = await db.execute<{ overdue: boolean }>(sql`
        SELECT EXISTS (SELECT 1 FROM monitors WHERE is_active AND next_run_at < now() - interval '5 minutes') AS overdue`);
      overdue = Boolean(rows[0]?.overdue);
    } catch {
      return reply.status(503).send({ ok: false, reason: "database" });
    }
    return overdue ? reply.status(503).send({ ok: false, reason: "scheduler" }) : { ok: true };
  });

  // Better Auth owns everything under /api/auth/*.
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    handler: async (req, reply) => {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      const headers = fromNodeHeaders(req.headers);
      const hasBody = req.method !== "GET" && req.body !== undefined;
      const response = await auth.handler(
        new Request(url, { method: req.method, headers, body: hasBody ? JSON.stringify(req.body) : undefined }),
      );
      reply.status(response.status);
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== "set-cookie") reply.header(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header("set-cookie", cookies);
      return reply.send(response.body ? await response.text() : null);
    },
  });

  registerPublicRoutes(app, db);
  registerLogIngestRoutes(app, db, {
    limiter: createIngestLimiter({ perMinute: opts.logIngestPerMinute ?? 60_000, redis }),
    publish: redis ? (orgId, event) => redis.publish(`live:${orgId}`, JSON.stringify(event)) : undefined,
  });

  // Everything else under /api requires a session and resolves the caller's organization.
  app.register(async (scope) => {
    scope.addHook("preHandler", async (req: FastifyRequest, reply) => {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!session) return reply.status(401).send({ error: "unauthorized" });
      const [m] = await db
        .select({ organizationId: memberships.organizationId })
        .from(memberships)
        .where(eq(memberships.userId, session.user.id))
        .limit(1);
      if (!m) return reply.status(403).send({ error: "no organization" });
      req.userId = session.user.id;
      req.orgId = m.organizationId;
    });

    scope.get("/api/me", async (req) => {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      const [org] = await db.select().from(organizations).where(eq(organizations.id, req.orgId));
      return {
        user: { id: req.userId, name: session?.user.name ?? "", email: session?.user.email ?? "" },
        organization: org ? { id: org.id, name: org.name, slug: org.slug } : null,
      };
    });

    registerReadRoutes(scope, db);
    registerLiveRoutes(scope, opts.redisUrl);
    registerLogReadRoutes(scope, db, { recentScanRows: opts.logSearchScanRows });

    scope.get("/api/monitors", async (req) =>
      db.select().from(monitors).where(eq(monitors.organizationId, req.orgId)).orderBy(desc(monitors.createdAt)),
    );

    scope.post(
      "/api/monitors",
      { schema: { body: { ...monitorBody, required: ["name", "url"] } } },
      async (req, reply) => {
        const body = req.body as Partial<typeof monitors.$inferInsert> & { name: string; url: string };
        const type: "http" | "tcp" = body.type ?? (body.url.startsWith("tcp://") ? "tcp" : "http");
        const problem = targetProblem(type, body.url);
        if (problem) return reply.status(400).send({ error: problem });
        const [created] = await db
          .insert(monitors)
          .values({ ...body, type, organizationId: req.orgId, nextRunAt: new Date() })
          .returning();
        return reply.status(201).send(created);
      },
    );

    scope.get("/api/monitors/:id", { schema: { params: idParams } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const [m] = await db
        .select()
        .from(monitors)
        .where(and(eq(monitors.id, id), eq(monitors.organizationId, req.orgId)));
      return m ?? reply.status(404).send({ error: "not found" });
    });

    scope.patch(
      "/api/monitors/:id",
      { schema: { params: idParams, body: monitorBody } },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const body = req.body as Partial<typeof monitors.$inferInsert>;
        if (Object.keys(body).length === 0) return reply.status(400).send({ error: "empty update" });
        const update: Partial<typeof monitors.$inferInsert> = { ...body };
        if (body.url !== undefined || body.type !== undefined) {
          const [current] = await db
            .select({ type: monitors.type, url: monitors.url })
            .from(monitors)
            .where(and(eq(monitors.id, id), eq(monitors.organizationId, req.orgId)));
          if (!current) return reply.status(404).send({ error: "not found" });
          const url = body.url ?? current.url;
          const type: "http" | "tcp" = body.type ?? (body.url !== undefined ? (url.startsWith("tcp://") ? "tcp" : "http") : current.type);
          const problem = targetProblem(type, url);
          if (problem) return reply.status(400).send({ error: problem });
          update.type = type;
        }
        // A new target, a shorter interval or a resume should be checked now, not when the old
        // schedule comes round (up to an hour away). Other edits keep the schedule.
        if (body.url !== undefined || body.type !== undefined || body.intervalSeconds !== undefined || body.isActive === true) {
          update.nextRunAt = new Date();
        }
        // A new address may present a different certificate: forget the old reading, so the next
        // check reads it and a warning already sent for the old one does not hide a new one.
        if (body.url !== undefined) {
          Object.assign(update, { certExpiresAt: null, certCheckedAt: null, certAlertedExpiry: null, certAlertedLevel: null });
        }
        const [m] = await db
          .update(monitors)
          .set(update)
          .where(and(eq(monitors.id, id), eq(monitors.organizationId, req.orgId)))
          .returning();
        return m ?? reply.status(404).send({ error: "not found" });
      },
    );

    scope.delete("/api/monitors/:id", { schema: { params: idParams } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const deleted = await db
        .delete(monitors)
        .where(and(eq(monitors.id, id), eq(monitors.organizationId, req.orgId)))
        .returning({ id: monitors.id });
      return deleted.length ? reply.status(204).send() : reply.status(404).send({ error: "not found" });
    });

    scope.get(
      "/api/monitors/:id/results",
      {
        schema: {
          params: idParams,
          querystring: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 } } },
        },
      },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        const { limit } = req.query as { limit: number };
        // Ownership check first: results are only visible through a monitor the caller's org owns.
        const [m] = await db
          .select({ id: monitors.id })
          .from(monitors)
          .where(and(eq(monitors.id, id), eq(monitors.organizationId, req.orgId)));
        if (!m) return reply.status(404).send({ error: "not found" });
        return db
          .select()
          .from(checkResults)
          .where(eq(checkResults.monitorId, id))
          .orderBy(desc(checkResults.checkedAt))
          .limit(limit);
      },
    );

    // ---- Notification channels ----
    const channelBody = {
      type: "object",
      additionalProperties: false,
      required: ["type", "name", "config"],
      properties: {
        type: { type: "string", enum: ["email", "slack", "webhook"] },
        name: { type: "string", minLength: 1, maxLength: 100 },
        config: { type: "object", additionalProperties: { type: "string" } },
        isActive: { type: "boolean" },
      },
    } as const;

    scope.get("/api/channels", async (req) =>
      db.select().from(notificationChannels).where(eq(notificationChannels.organizationId, req.orgId)),
    );

    scope.post("/api/channels", { schema: { body: channelBody } }, async (req, reply) => {
      const body = req.body as { type: "email" | "slack" | "webhook"; name: string; config: Record<string, string>; isActive?: boolean };
      let config: Record<string, string>;
      if (body.type === "email") {
        const to = body.config.to;
        if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return reply.status(400).send({ error: "email channel needs config.to (an email address)" });
        config = { to };
      } else {
        const url = body.config.url;
        const ok = (() => {
          try {
            return !!url && new URL(url).protocol === "https:";
          } catch {
            return false;
          }
        })();
        if (!ok) return reply.status(400).send({ error: `${body.type} channel needs config.url (an https:// URL)` });
        config = { url: url! };
      }
      const [created] = await db
        .insert(notificationChannels)
        .values({ organizationId: req.orgId, type: body.type, name: body.name, config, isActive: body.isActive ?? true })
        .returning();
      return reply.status(201).send(created);
    });

    scope.delete("/api/channels/:id", { schema: { params: idParams } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const deleted = await db
        .delete(notificationChannels)
        .where(and(eq(notificationChannels.id, id), eq(notificationChannels.organizationId, req.orgId)))
        .returning({ id: notificationChannels.id });
      return deleted.length ? reply.status(204).send() : reply.status(404).send({ error: "not found" });
    });

    // ---- Incidents ----
    const orgMonitorIds = () => db.select({ id: monitors.id }).from(monitors);

    scope.get(
      "/api/incidents",
      { schema: { querystring: { type: "object", properties: { open: { type: "boolean" }, monitorId: { type: "string", format: "uuid" }, limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } } } } },
      async (req) => {
        const { open, limit, monitorId } = req.query as { open?: boolean; limit: number; monitorId?: string };
        const mine = await orgMonitorIds().where(eq(monitors.organizationId, req.orgId));
        const ids = mine.map((m) => m.id).filter((id) => !monitorId || id === monitorId);
        if (!ids.length) return [];
        return db
          .select()
          .from(incidents)
          .where(and(inArray(incidents.monitorId, ids), open ? sql`${incidents.resolvedAt} IS NULL` : undefined))
          .orderBy(desc(incidents.startedAt))
          .limit(limit);
      },
    );

    scope.post("/api/incidents/:id/acknowledge", { schema: { params: idParams } }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const mine = await orgMonitorIds().where(eq(monitors.organizationId, req.orgId));
      const ids = mine.map((m) => m.id);
      if (!ids.length) return reply.status(404).send({ error: "not found" });
      const [updated] = await db
        .update(incidents)
        .set({ acknowledgedBy: req.userId, acknowledgedAt: new Date() })
        .where(and(eq(incidents.id, id), inArray(incidents.monitorId, ids)))
        .returning();
      return updated ?? reply.status(404).send({ error: "not found" });
    });
  });

  return app;
}
