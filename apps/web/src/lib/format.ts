export const formatMs = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? "—" : ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms).toLocaleString("en")} ms`;

export function formatPct(p: number | null | undefined): string {
  if (p === null || p === undefined) return "—";
  return `${p >= 99.995 ? "100" : p.toFixed(p >= 99 ? 2 : 1)}%`;
}

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function formatDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h} h ${mins % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export const formatClock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });

export const formatTime = (iso: string) =>
  new Date(iso).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export const INTERVALS = [
  { value: 30, label: "30 seconds" },
  { value: 60, label: "1 minute" },
  { value: 300, label: "5 minutes" },
  { value: 900, label: "15 minutes" },
  { value: 1800, label: "30 minutes" },
  { value: 3600, label: "1 hour" },
] as const;

export const intervalLabel = (s: number) => INTERVALS.find((i) => i.value === s)?.label ?? `${s} s`;

/** Stored error classes in plain language. */
export function describeCheckError(code: string | null | undefined): string {
  if (!code) return "";
  if (code.startsWith("unexpected_status")) {
    const m = code.match(/got (\d+), expected (\d+)/);
    return m ? `Returned ${m[1]}, expected ${m[2]}` : "Unexpected status code";
  }
  const map: Record<string, string> = {
    timeout: "No response before the time limit",
    dns: "Hostname couldn't be found",
    connection_refused: "Connection refused",
    connection_reset: "Connection was reset",
    tls: "Certificate or TLS problem",
    redirect_loop: "Too many redirects",
    keyword_missing: "Expected text missing from the page",
    network_error: "Network error",
    invalid_target: "Address is not valid",
  };
  return map[code] ?? code;
}
