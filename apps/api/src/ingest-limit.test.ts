import { describe, expect, it } from "vitest";
import { createIngestLimiter } from "./ingest-limit.js";

describe("in-memory ingest limiter", () => {
  it("allows up to the budget per minute and per organization, then resets in the next window", async () => {
    let t = 120_000 + 15_000; // 15 s into a window
    const limiter = createIngestLimiter({ perMinute: 100, now: () => t });

    expect(await limiter.take("a", 60)).toEqual({ ok: true });
    expect(await limiter.take("a", 40)).toEqual({ ok: true });
    expect(await limiter.take("a", 1)).toEqual({ ok: false, retryAfterSeconds: 45 });
    expect(await limiter.take("b", 100)).toEqual({ ok: true }); // another organization has its own budget

    t += 45_000; // next window
    expect(await limiter.take("a", 100)).toEqual({ ok: true });
  });

  it("refuses a batch larger than what is left without spending the rest", async () => {
    const limiter = createIngestLimiter({ perMinute: 10, now: () => 0 });
    expect(await limiter.take("a", 8)).toEqual({ ok: true });
    expect((await limiter.take("a", 5)).ok).toBe(false);
    expect(await limiter.take("a", 2)).toEqual({ ok: true });
  });

  it("is off at zero", async () => {
    const limiter = createIngestLimiter({ perMinute: 0 });
    expect(await limiter.take("a", 1_000_000)).toEqual({ ok: true });
  });
});
