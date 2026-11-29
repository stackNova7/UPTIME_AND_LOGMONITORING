import net from "node:net";

export interface CheckTarget {
  url: string;
  timeoutMs: number;
  expectedStatus: number;
  keyword: string | null;
  headers: Record<string, string>;
}

export interface CheckOutcome {
  status: "up" | "down";
  responseTimeMs: number | null;
  statusCode: number | null;
  error: string | null;
}

const MAX_REDIRECTS = 5;

/** Walks an error's cause chain looking for a Node/undici error code. */
function errorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur && typeof cur === "object"; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Maps a thrown network error to a stable, storable error class. */
export function classifyError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const code = errorCode(err) ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ECONNRESET") return "connection_reset";
  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return "timeout";
  if (code.startsWith("ERR_TLS") || code.includes("CERT") || code.startsWith("ERR_SSL")) return "tls";
  return "network_error";
}

/**
 * One HTTP check. A single AbortSignal covers connecting, every redirect hop and reading the
 * body, so a server that answers instantly but dribbles bytes forever still hits the deadline.
 * A response that is slow but finishes inside the deadline counts as up; its response time is
 * recorded so the dashboard can show it.
 */
export async function performHttpCheck(
  target: CheckTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<CheckOutcome> {
  const started = performance.now();
  const signal = AbortSignal.timeout(target.timeoutMs);
  const elapsed = () => Math.round(performance.now() - started);
  // If a 3xx is the expected answer, don't follow it.
  const followRedirects = target.expectedStatus < 300 || target.expectedStatus >= 400;

  try {
    let url = target.url;
    let res: Response | undefined;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetchImpl(url, { method: "GET", headers: target.headers, redirect: "manual", signal });
      const location = res.headers.get("location");
      const isRedirect = res.status >= 300 && res.status < 400 && location;
      if (!followRedirects || !isRedirect) break;
      await res.body?.cancel();
      if (hop === MAX_REDIRECTS) {
        return { status: "down", responseTimeMs: elapsed(), statusCode: res.status, error: "redirect_loop" };
      }
      url = new URL(location, url).toString();
    }
    if (!res) throw new Error("no response");

    // Always drain the body inside the deadline.
    const body = target.keyword ? await res.text() : (await res.arrayBuffer(), "");
    const responseTimeMs = elapsed();

    if (res.status !== target.expectedStatus) {
      return {
        status: "down",
        responseTimeMs,
        statusCode: res.status,
        error: `unexpected_status: got ${res.status}, expected ${target.expectedStatus}`,
      };
    }
    if (target.keyword && !body.includes(target.keyword)) {
      return { status: "down", responseTimeMs, statusCode: res.status, error: "keyword_missing" };
    }
    return { status: "up", responseTimeMs, statusCode: res.status, error: null };
  } catch (err) {
    return { status: "down", responseTimeMs: elapsed(), statusCode: null, error: classifyError(err) };
  }
}

/** TCP check: up if a connection to host:port opens within the timeout. url is tcp://host:port. */
export function performTcpCheck(target: { url: string; timeoutMs: number }): Promise<CheckOutcome> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const down = (error: string): CheckOutcome => ({
    status: "down",
    responseTimeMs: elapsed(),
    statusCode: null,
    error,
  });

  let host: string;
  let port: number;
  try {
    const u = new URL(target.url);
    host = u.hostname.replace(/^\[|\]$/g, "");
    port = Number(u.port);
    if (!port) throw new Error("missing port");
  } catch {
    return Promise.resolve(down("invalid_target"));
  }

  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (o: CheckOutcome) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(o);
    };
    socket.setTimeout(target.timeoutMs, () => finish(down("timeout")));
    socket.once("connect", () => finish({ status: "up", responseTimeMs: elapsed(), statusCode: null, error: null }));
    socket.once("error", (err) => finish(down(classifyError(err))));
  });
}
