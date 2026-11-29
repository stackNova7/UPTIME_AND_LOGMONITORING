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

export function classifyError(err: unknown): string {
  const name = (err as { name?: string } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timeout";
  const code = errorCode(err) ?? "";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "dns";
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ECONNRESET") return "connection_reset";
  if (code.startsWith("ERR_TLS") || code.includes("CERT") || code === "DEPTH_ZERO_SELF_SIGNED_CERT")
    return "tls";
  if (code === "UND_ERR_CONNECT_TIMEOUT") return "timeout";
  return "network_error";
}

/**
 * One HTTP check. The whole request, including reading the body, is bounded by timeoutMs.
 * Phase 2 extends this (redirect policy, slow-but-alive handling, TCP probe).
 */
export async function performHttpCheck(
  target: CheckTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<CheckOutcome> {
  const started = performance.now();
  const signal = AbortSignal.timeout(target.timeoutMs);
  try {
    const res = await fetchImpl(target.url, {
      method: "GET",
      headers: target.headers,
      redirect: "follow",
      signal,
    });
    const body = target.keyword ? await res.text() : (await res.arrayBuffer(), "");
    const responseTimeMs = Math.round(performance.now() - started);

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
    return {
      status: "down",
      responseTimeMs: Math.round(performance.now() - started),
      statusCode: null,
      error: classifyError(err),
    };
  }
}
