import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { performHttpCheck, type CheckTarget } from "./check.js";

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/ok") return void res.end("hello world");
    if (req.url === "/500") return void res.writeHead(500).end("boom");
    if (req.url === "/slow") return; // never responds
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const target = (path: string, over: Partial<CheckTarget> = {}): CheckTarget => ({
  url: base + path,
  timeoutMs: 1000,
  expectedStatus: 200,
  keyword: null,
  headers: {},
  ...over,
});

describe("performHttpCheck", () => {
  it("reports up for the expected status", async () => {
    const r = await performHttpCheck(target("/ok"));
    expect(r).toMatchObject({ status: "up", statusCode: 200, error: null });
    expect(r.responseTimeMs).toBeGreaterThanOrEqual(0);
  });

  it("reports down on an unexpected status", async () => {
    const r = await performHttpCheck(target("/500"));
    expect(r.status).toBe("down");
    expect(r.statusCode).toBe(500);
    expect(r.error).toMatch(/^unexpected_status/);
  });

  it("checks for a keyword in the body", async () => {
    expect((await performHttpCheck(target("/ok", { keyword: "hello" }))).status).toBe("up");
    const miss = await performHttpCheck(target("/ok", { keyword: "absent" }));
    expect(miss).toMatchObject({ status: "down", error: "keyword_missing" });
  });

  it("enforces the hard timeout", async () => {
    const started = Date.now();
    const r = await performHttpCheck(target("/slow", { timeoutMs: 300 }));
    expect(r).toMatchObject({ status: "down", error: "timeout" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("classifies a refused connection", async () => {
    // Port 1 is on fetch's blocked-port list, so grab a free port and close it instead.
    const probe = http.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const r = await performHttpCheck({ ...target("/"), url: `http://127.0.0.1:${port}/` });
    expect(r).toMatchObject({ status: "down", error: "connection_refused" });
  });

  it("classifies a DNS failure", async () => {
    const r = await performHttpCheck({ ...target("/"), url: "http://no-such-host.invalid/" });
    expect(r).toMatchObject({ status: "down", error: "dns" });
  });
});
