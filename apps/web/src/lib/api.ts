export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public path: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Same-origin JSON call. Session cookies travel automatically; /api is proxied to the API. */
export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, headers, ...rest } = init;
  let res: Response;
  try {
    res = await fetch(path, {
      ...rest,
      headers: { ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  } catch {
    throw new ApiError(0, "network", path);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const b = body as { error?: string; message?: string } | undefined;
    throw new ApiError(res.status, b?.error ?? b?.message ?? res.statusText, path);
  }
  return body as T;
}

/** Plain-language copy for a failed call: what happened, and what to do next. */
export function describeError(err: unknown, doing: string): string {
  if (err instanceof ApiError) {
    if (err.status === 0) return `We couldn't ${doing}. Check your connection and try again.`;
    if (err.status >= 500) return `We couldn't ${doing}. Something went wrong on our side. Try again in a moment.`;
    if (err.status === 404) return `We couldn't find that. It may have been deleted.`;
  }
  return `We couldn't ${doing}. Try again.`;
}

export function errorDetails(err: unknown): string {
  const e = err instanceof ApiError ? { status: err.status, message: err.message, path: err.path } : { message: String(err) };
  return JSON.stringify({ ...e, at: new Date().toISOString(), route: typeof location === "undefined" ? "" : location.pathname }, null, 2);
}
