import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { performHttpCheck, performTcpCheck, probeCertificate, type CheckTarget } from "./check.js";

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/ok") return void res.end("hello world");
    if (req.url === "/500") return void res.writeHead(500).end("boom");
    if (req.url === "/slow") return; // never responds
    if (req.url === "/slow-ok") return void setTimeout(() => res.end("late but fine"), 400);
    if (req.url === "/dribble") {
      // Answers immediately, then keeps the body open forever: slow-but-alive.
      res.writeHead(200);
      res.write("a");
      const t = setInterval(() => res.write("a"), 50);
      res.on("close", () => clearInterval(t));
      return;
    }
    if (req.url === "/r1") return void res.writeHead(302, { location: "/r2" }).end();
    if (req.url === "/r2") return void res.writeHead(302, { location: "/ok" }).end();
    if (req.url === "/loop") return void res.writeHead(302, { location: "/loop" }).end();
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

  it("treats a slow response that finishes inside the deadline as up", async () => {
    const r = await performHttpCheck(target("/slow-ok", { timeoutMs: 2000 }));
    expect(r.status).toBe("up");
    expect(r.responseTimeMs).toBeGreaterThanOrEqual(350);
  });

  it("applies the hard deadline to a body that never finishes", async () => {
    const started = Date.now();
    const r = await performHttpCheck(target("/dribble", { timeoutMs: 400 }));
    expect(r).toMatchObject({ status: "down", error: "timeout" });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("follows redirects", async () => {
    expect(await performHttpCheck(target("/r1"))).toMatchObject({ status: "up", statusCode: 200 });
  });

  it("does not follow a redirect when a 3xx is expected", async () => {
    expect(await performHttpCheck(target("/r1", { expectedStatus: 302 }))).toMatchObject({ status: "up", statusCode: 302 });
  });

  it("detects a redirect loop", async () => {
    expect(await performHttpCheck(target("/loop"))).toMatchObject({ status: "down", error: "redirect_loop" });
  });

  it("classifies a TLS failure (self-signed certificate)", async () => {
    const dir = fileURLToPath(new URL("../test/fixtures/", import.meta.url));
    const tls = https.createServer(
      { key: fs.readFileSync(dir + "key.pem"), cert: fs.readFileSync(dir + "cert.pem") },
      (_q, res) => void res.end("secure"),
    );
    await new Promise<void>((r) => tls.listen(0, "127.0.0.1", r));
    const port = (tls.address() as AddressInfo).port;
    try {
      const r = await performHttpCheck({ ...target("/"), url: `https://127.0.0.1:${port}/` });
      expect(r).toMatchObject({ status: "down", error: "tls" });
    } finally {
      await new Promise<void>((r) => tls.close(() => r()));
    }
  });

  it("classifies a DNS failure", async () => {
    const r = await performHttpCheck({ ...target("/"), url: "http://no-such-host.invalid/" });
    expect(r).toMatchObject({ status: "down", error: "dns" });
  });
});

describe("performTcpCheck", () => {
  it("is up when the port accepts connections and down when it does not", async () => {
    const srv = net.createServer((s) => s.end());
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    expect(await performTcpCheck({ url: `tcp://127.0.0.1:${port}`, timeoutMs: 1000 })).toMatchObject({
      status: "up",
      error: null,
    });
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await performTcpCheck({ url: `tcp://127.0.0.1:${port}`, timeoutMs: 1000 })).toMatchObject({
      status: "down",
      error: "connection_refused",
    });
  });

  it("reports down for an unreachable host and rejects a malformed target", async () => {
    // Whether a non-routable address hangs (timeout) or is refused immediately depends on the
    // network, so only assert that the check ends down, quickly, with a classified error.
    const started = Date.now();
    const r = await performTcpCheck({ url: "tcp://10.255.255.1:81", timeoutMs: 300 });
    expect(r.status).toBe("down");
    expect(r.error).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await performTcpCheck({ url: "tcp://nohost", timeoutMs: 300 })).toMatchObject({ error: "invalid_target" });
  });
});

describe("probeCertificate", () => {
  it("reads the expiry, subject and issuer even of a self-signed certificate", async () => {
    const dir = fileURLToPath(new URL("../test/fixtures/", import.meta.url));
    const tls = https.createServer(
      { key: fs.readFileSync(dir + "key.pem"), cert: fs.readFileSync(dir + "cert.pem") },
      (_q, res) => void res.end("secure"),
    );
    await new Promise<void>((r) => tls.listen(0, "127.0.0.1", r));
    const port = (tls.address() as AddressInfo).port;
    try {
      const info = await probeCertificate(`https://127.0.0.1:${port}/some/path`, 2000);
      // The fixture is a self-signed localhost certificate valid until 2126.
      expect(info).toEqual({ expiresAt: new Date("2126-11-05T11:05:44Z"), subject: "localhost", issuer: "localhost" });
    } finally {
      await new Promise<void>((r) => tls.close(() => r()));
    }
  });

  it("returns null, without throwing, for plain http, a closed port and a bad address", async () => {
    expect(await probeCertificate(`${base}/ok`, 1000)).toBeNull();
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await probeCertificate(`https://127.0.0.1:${port}/`, 1000)).toBeNull();
    expect(await probeCertificate("not a url", 1000)).toBeNull();
  });

  it("gives up at the deadline when the server never finishes the handshake", async () => {
    const silent = net.createServer(() => {}); // accepts, then says nothing
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const port = (silent.address() as AddressInfo).port;
    const started = Date.now();
    try {
      expect(await probeCertificate(`https://127.0.0.1:${port}/`, 300)).toBeNull();
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      silent.close();
    }
  });
});
