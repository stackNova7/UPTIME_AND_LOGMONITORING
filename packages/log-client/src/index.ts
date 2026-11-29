export type Level = "debug" | "info" | "warn" | "error" | "fatal";

export interface LoggerOptions {
  /** API key created on the API keys page. */
  apiKey: string;
  /** Base URL of the service, for example https://uptime.example.com */
  url: string;
  /** Service name stored with every entry and used for filtering. */
  service: string;
  /** How often buffered entries are sent. Default 2000 ms. */
  flushIntervalMs?: number;
  /** Send immediately once this many entries are buffered. Default 100, at most 500. */
  maxBatch?: number;
  /** Entries kept while the server is unreachable; the oldest are dropped beyond this. Default 5000. */
  maxBuffer?: number;
  /** Called when entries are dropped or a send fails. Never throws into your code. */
  onError?: (error: Error) => void;
  /** Override for tests or older runtimes. Defaults to global fetch. */
  fetch?: typeof fetch;
}

interface Entry {
  timestamp: string;
  level: Level;
  message: string;
  attrs?: Record<string, unknown>;
}

/**
 * Buffers log entries and sends them in batches. Logging never throws and never blocks: if the
 * service is down, entries wait in a bounded buffer and are retried with backoff, in order.
 * Call `close()` before the process exits to flush what is left.
 */
export class Logger {
  private buffer: Entry[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private inFlight: Promise<void> | undefined;
  private failures = 0;
  private nextAttemptAt = 0;
  private closed = false;
  private readonly o: Required<Omit<LoggerOptions, "onError" | "fetch">> & Pick<LoggerOptions, "onError" | "fetch">;

  constructor(options: LoggerOptions) {
    this.o = {
      flushIntervalMs: 2000,
      maxBatch: 100,
      maxBuffer: 5000,
      ...options,
      url: options.url.replace(/\/+$/, ""),
    };
    this.o.maxBatch = Math.min(Math.max(1, this.o.maxBatch), 500);
    this.timer = setInterval(() => void this.flush(), this.o.flushIntervalMs);
    this.timer.unref?.(); // an idle logger must not keep the process alive
  }

  debug(message: string, attrs?: Record<string, unknown>) { this.log("debug", message, attrs); }
  info(message: string, attrs?: Record<string, unknown>) { this.log("info", message, attrs); }
  warn(message: string, attrs?: Record<string, unknown>) { this.log("warn", message, attrs); }
  error(message: string, attrs?: Record<string, unknown>) { this.log("error", message, attrs); }
  fatal(message: string, attrs?: Record<string, unknown>) { this.log("fatal", message, attrs); }

  log(level: Level, message: string, attrs?: Record<string, unknown>): void {
    if (this.closed) return;
    this.buffer.push({ timestamp: new Date().toISOString(), level, message: String(message).slice(0, 8192), ...(attrs ? { attrs } : {}) });
    const over = this.buffer.length - this.o.maxBuffer;
    if (over > 0) {
      this.buffer.splice(0, over);
      this.report(new Error(`log buffer full: dropped ${over} oldest entries`));
    }
    if (this.buffer.length >= this.o.maxBatch) void this.flush();
  }

  /** Sends everything currently buffered. Resolves when done; never rejects. */
  async flush(): Promise<void> {
    // One request at a time keeps entries in order. Waiting callers then pick up what arrived meanwhile.
    while (this.inFlight) await this.inFlight;
    if (!this.buffer.length || Date.now() < this.nextAttemptAt) return;
    this.inFlight = this.sendAll().finally(() => (this.inFlight = undefined));
    await this.inFlight;
  }

  /** Flushes and stops the timer. Later log calls are ignored. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.nextAttemptAt = 0; // a final attempt, even if we were backing off
    await this.flush();
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }

  private async sendAll(): Promise<void> {
    while (this.buffer.length) {
      const batch = this.buffer.slice(0, Math.min(this.o.maxBatch, 500));
      let res: Response;
      try {
        res = await (this.o.fetch ?? fetch)(`${this.o.url}/api/logs`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${this.o.apiKey}` },
          body: JSON.stringify({ service: this.o.service, logs: batch }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        return this.backOff(err instanceof Error ? err : new Error(String(err)));
      }
      if (res.ok) {
        this.buffer.splice(0, batch.length);
        this.failures = 0;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        // A rate limit says when the budget refills; waiting less would only be refused again.
        const retryAfter = Number(res.headers.get("retry-after"));
        const minWaitMs = res.status === 429 && retryAfter > 0 ? Math.min(retryAfter, 300) * 1000 : 0;
        return this.backOff(new Error(`log service answered HTTP ${res.status}`), minWaitMs);
      }
      // 400 or 401: the same batch would fail forever, so drop it rather than block everything behind it.
      this.buffer.splice(0, batch.length);
      this.report(new Error(`log service rejected ${batch.length} entries with HTTP ${res.status}; dropped them`));
    }
  }

  private backOff(error: Error, minWaitMs = 0): void {
    this.failures += 1;
    this.nextAttemptAt = Date.now() + Math.max(minWaitMs, Math.min(30_000, 1000 * 2 ** (this.failures - 1)));
    this.report(error);
  }

  private report(error: Error): void {
    try {
      this.o.onError?.(error);
    } catch {
      // A throwing error handler must not break logging.
    }
  }
}

export function createLogger(options: LoggerOptions): Logger {
  return new Logger(options);
}
