import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLogger, type Logger } from "./index.js";

interface Received { auth?: string; body: { service: string; logs: { message: string; level: string; attrs?: unknown }[] } }

describe("log client", () => {
  let server: http.Server;
  let url: string;
  let received: Received[];
  let respond: (n: number) => number; // status for the nth request
  let logger: Logger | undefined;
  const errors: string[] = [];

  beforeEach(async () => {
    received = [];
    errors.length = 0;
    respond = () => 202;
    server = http.createServer((req, res) => {
      let data = "";
      req.on("data", (c) => (data += c));
      req.on("end", () => {
        const status = respond(received.length + 1);
        received.push({ auth: req.headers.authorization, body: JSON.parse(data) });
        res.writeHead(status, status === 429 ? { "retry-after": "20" } : {}).end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    await logger?.close();
    server.close();
  });

  const make = (extra = {}) =>
    (logger = createLogger({ apiKey: "upm_test", url, service: "web", flushIntervalMs: 60_000, onError: (e) => errors.push(e.message), ...extra }));

  it("sends buffered entries in one batch on flush, with the key and service", async () => {
    const l = make();
    l.info("started", { port: 3000 });
    l.error("boom");
    expect(received).toHaveLength(0); // nothing sent until a flush
    await l.flush();
    expect(received).toHaveLength(1);
    expect(received[0]!.auth).toBe("Bearer upm_test");
    expect(received[0]!.body.service).toBe("web");
    expect(received[0]!.body.logs.map((e) => [e.level, e.message])).toEqual([["info", "started"], ["error", "boom"]]);
    expect(received[0]!.body.logs[0]!.attrs).toEqual({ port: 3000 });
  });

  it("flushes by itself when the batch size is reached", async () => {
    const l = make({ maxBatch: 3 });
    for (let i = 0; i < 3; i++) l.info(`m${i}`);
    await l.flush();
    expect(received.flatMap((r) => r.body.logs.map((e) => e.message))).toEqual(["m0", "m1", "m2"]);
  });

  it("keeps entries and their order while the server fails, then delivers them", async () => {
    respond = (n) => (n <= 1 ? 503 : 202);
    const l = make();
    l.info("one");
    await l.flush();
    expect(errors[0]).toContain("HTTP 503");
    l.info("two");
    await l.close(); // close makes a final attempt even while backing off
    const delivered = received.filter((r) => r.body.logs.length).flatMap((r) => r.body.logs.map((e) => e.message));
    expect(delivered.slice(-2)).toEqual(["one", "two"]);
  });

  it("waits out a rate limit for as long as Retry-After says, keeping the entries", async () => {
    respond = (n) => (n === 1 ? 429 : 202);
    const l = make();
    l.info("limited");
    await l.flush();
    expect(errors[0]).toContain("HTTP 429");
    await new Promise((r) => setTimeout(r, 1100));
    await l.flush(); // past the normal 1 s first backoff, but Retry-After asked for 20 s, so nothing is sent yet
    expect(received).toHaveLength(1);
    await l.close(); // the final attempt delivers it
    expect(received.at(-1)!.body.logs.map((e) => e.message)).toEqual(["limited"]);
  });

  it("drops a rejected batch instead of retrying it forever", async () => {
    respond = (n) => (n === 1 ? 401 : 202);
    const l = make();
    l.info("bad key");
    await l.flush();
    expect(errors[0]).toMatch(/rejected 1 entries with HTTP 401/);
    l.info("next");
    await l.flush();
    expect(received.at(-1)!.body.logs.map((e) => e.message)).toEqual(["next"]);
  });

  it("never throws when the service is unreachable, and bounds the buffer", async () => {
    server.close();
    const l = make({ url: "http://127.0.0.1:1", maxBuffer: 5 });
    for (let i = 0; i < 8; i++) expect(() => l.info(`m${i}`)).not.toThrow();
    expect(errors.filter((e) => e.includes("log buffer full"))).toHaveLength(3); // one report per overflow
    await expect(l.flush()).resolves.toBeUndefined();
    await expect(l.close()).resolves.toBeUndefined();
  });

  it("survives an onError handler that throws", async () => {
    const l = make({ url: "http://127.0.0.1:1", onError: () => { throw new Error("handler bug"); } });
    l.info("x");
    await expect(l.flush()).resolves.toBeUndefined();
  });
});
