import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

/**
 * Server-Sent Events stream of check results for the caller's organization.
 * One-way is all the dashboard needs, and SSE rides on the existing cookie session and the Next
 * rewrite without any upgrade handling. Each client gets its own Redis subscriber so a slow or
 * dead client can never hold up the others.
 */
export function registerLiveRoutes(scope: FastifyInstance, redisUrl: string | undefined) {
  const open = new Set<() => void>();
  scope.get("/api/stream", (req, reply) => {
    if (!redisUrl) return reply.status(503).send({ error: "live updates are not configured" });

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 3000\n\n");

    const sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
    sub.on("error", () => {});
    void sub.subscribe(`live:${req.orgId}`);
    sub.on("message", (_channel, message) => res.write(`data: ${message}\n\n`));

    // Comment lines keep proxies from closing an idle stream.
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      sub.disconnect();
      open.delete(end);
    };
    const end = () => {
      cleanup();
      res.end();
    };
    open.add(end);
    req.raw.on("close", cleanup);
  });

  // Open streams would otherwise block shutdown.
  scope.addHook("onClose", async () => {
    for (const end of open) end();
  });
}
