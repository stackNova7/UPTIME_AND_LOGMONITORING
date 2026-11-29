import type { Redis } from "ioredis";

export type TakeResult = { ok: true } | { ok: false; retryAfterSeconds: number };

/** Per-organization budget of log entries per minute. `take` reserves `n` entries or says when to retry. */
export interface IngestLimiter {
  take(orgId: string, n: number): Promise<TakeResult>;
}

const WINDOW_MS = 60_000;

function retryAfter(now: number): number {
  return Math.max(1, Math.ceil((WINDOW_MS - (now % WINDOW_MS)) / 1000));
}

/**
 * Fixed one-minute windows. Redis-backed when a client is given, so several API instances share
 * one budget; otherwise kept in memory, which is right for a single instance and for tests.
 *
 * A fixed window can let up to twice the limit through around a window boundary. That is fine for
 * its purpose, which is to stop one noisy or runaway sender from filling the database, not to meter.
 * If Redis is unreachable the limiter lets the batch through: losing logs is worse than a short
 * stretch without a limit.
 *
 * `perMinute <= 0` turns the limit off.
 */
export function createIngestLimiter(opts: { perMinute: number; redis?: Redis; now?: () => number }): IngestLimiter {
  const now = opts.now ?? Date.now;
  if (opts.perMinute <= 0) return { take: async () => ({ ok: true }) };

  if (opts.redis) {
    const redis = opts.redis;
    return {
      async take(orgId, n) {
        const t = now();
        const key = `upm:logs:rate:${orgId}:${Math.floor(t / WINDOW_MS)}`;
        try {
          const res = await redis.multi().incrby(key, n).pexpire(key, WINDOW_MS * 2).exec();
          const used = Number(res?.[0]?.[1] ?? 0);
          if (used <= opts.perMinute) return { ok: true };
          // Give the reservation back so a rejected batch does not eat into the budget it was refused.
          await redis.decrby(key, n);
          return { ok: false, retryAfterSeconds: retryAfter(t) };
        } catch {
          return { ok: true };
        }
      },
    };
  }

  const used = new Map<string, { window: number; count: number }>();
  return {
    async take(orgId, n) {
      const t = now();
      const window = Math.floor(t / WINDOW_MS);
      const cur = used.get(orgId);
      const count = cur && cur.window === window ? cur.count : 0;
      if (count + n > opts.perMinute) return { ok: false, retryAfterSeconds: retryAfter(t) };
      used.set(orgId, { window, count: count + n });
      if (used.size > 10_000) {
        for (const [k, v] of used) if (v.window !== window) used.delete(k);
      }
      return { ok: true };
    },
  };
}
