export interface Tick {
  at: string;
  status: "up" | "down";
  ms: number | null;
}

export interface Monitor {
  id: string;
  organizationId: string;
  name: string;
  type: "http" | "tcp";
  url: string;
  intervalSeconds: number;
  timeoutMs: number;
  expectedStatus: number;
  keyword: string | null;
  isActive: boolean;
  isPublic: boolean;
  failureThreshold: number;
  recoveryThreshold: number;
  state: "up" | "down";
  createdAt: string;
  /** Expiry of the HTTPS certificate, read every few hours for https:// monitors; null until read. */
  certExpiresAt: string | null;
}

export interface OverviewMonitor extends Monitor {
  uptime24h: number | null;
  lastCheckedAt: string | null;
  lastResponseMs: number | null;
  openIncidentId: string | null;
  ticks: Tick[];
}

export interface Incident {
  id: string;
  monitorId: string;
  startedAt: string;
  resolvedAt: string | null;
  cause: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
}

export interface Channel {
  id: string;
  type: "email" | "slack" | "webhook";
  name: string;
  config: Record<string, string>;
  isActive: boolean;
}

export interface Stats {
  window: "24h" | "7d" | "30d";
  checks: number;
  up: number;
  down: number;
  uptime: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface SeriesPoint {
  t: string;
  up: number;
  down: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface CheckResult {
  monitorId: string;
  checkedAt: string;
  status: "up" | "down";
  responseTimeMs: number | null;
  statusCode: number | null;
  error: string | null;
}

export type MonitorView = "up" | "down" | "paused" | "waiting";

export function viewState(m: Pick<OverviewMonitor, "isActive" | "state" | "lastCheckedAt">): MonitorView {
  if (!m.isActive) return "paused";
  if (!m.lastCheckedAt) return "waiting";
  return m.state;
}

export type LogLevel = "debug" | "info" | "warn" | "error" | "fatal";

export interface LogEntry {
  /** Ingest sequence number, unique per entry. */
  id: string;
  ts: string;
  service: string;
  level: LogLevel;
  message: string;
  attrs: Record<string, unknown>;
}

export interface LogsPage {
  entries: LogEntry[];
  /** Cursor for the next, older page. */
  nextBefore: string | null;
  /** On the first page only: where the live tail starts. */
  tailAfter?: string;
}

export interface LogTail {
  entries: LogEntry[];
  after: string;
  /** True when there are more new entries than one tail call returns. */
  more: boolean;
}

export interface TimelineBucket {
  t: string;
  total: number;
  errors: number;
}

export interface TimelineIncident {
  id: string;
  monitorId: string;
  monitorName: string;
  startedAt: string;
  resolvedAt: string | null;
}

/** A burst of errors in one service's logs, found by the worker every minute. */
export interface TimelineSpike {
  id: string;
  service: string;
  startedAt: string;
  resolvedAt: string | null;
  /** Errors are counted per window of this many minutes. */
  windowMinutes: number;
  /** Errors in the window when it was detected, and the most while it lasted. */
  errors: number;
  peakErrors: number;
  /** Errors per window in the hour before it began. */
  normalPerWindow: number;
  samples: { message: string; count: number }[];
}

export interface Timeline {
  window: "24h" | "7d";
  bucketSeconds: number;
  buckets: TimelineBucket[];
  incidents: TimelineIncident[];
  spikes: TimelineSpike[];
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CreatedApiKey extends ApiKey {
  key: string;
}
