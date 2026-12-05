"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronLeft, ExternalLink, Pause, Pencil, Play, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { LatencyChart, LatencyTable } from "@/components/latency-chart";
import { StatusLabel } from "@/components/status-label";
import { EmptyState, ErrorPanel } from "@/components/states";
import { api, describeError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { useDocumentTitle } from "@/lib/use-document-title";
import {
  certificateStatus,
  describeCheckError,
  formatDateTime,
  formatDuration,
  formatMs,
  formatPct,
  intervalLabel,
  relativeTime,
} from "@/lib/format";
import { viewState, type CheckResult, type Incident, type Monitor, type SeriesPoint, type Stats } from "@/lib/types";
import { cn } from "@/lib/utils";

type Win = "24h" | "7d" | "30d";
const WINDOWS: { id: Win; label: string; ms: number }[] = [
  { id: "24h", label: "24 hours", ms: 24 * 3600_000 },
  { id: "7d", label: "7 days", ms: 7 * 24 * 3600_000 },
  { id: "30d", label: "30 days", ms: 30 * 24 * 3600_000 },
];

export default function MonitorDetailPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [win, setWin] = useState<Win>("24h");
  const [asTable, setAsTable] = useState(false);
  const [actionError, setActionError] = useState<string>();

  const monitor = useApi<Monitor>(`/api/monitors/${id}`, { interval: 30_000, live: true });
  useDocumentTitle(monitor.data?.name);
  const stats = useApi<Stats>(`/api/monitors/${id}/stats?window=${win}`, { interval: 60_000, live: true });
  const series = useApi<{ bucketSeconds: number; points: SeriesPoint[] }>(`/api/monitors/${id}/series?window=${win}`, { interval: 30_000 });
  const incidents = useApi<Incident[]>(`/api/incidents?monitorId=${id}&limit=10`, { interval: 30_000, live: true });
  const results = useApi<CheckResult[]>(`/api/monitors/${id}/results?limit=25`, { interval: 30_000, live: true });

  const m = monitor.data;
  if (monitor.error && !m) {
    return <ErrorPanel error={monitor.error} doing="load this monitor" onRetry={monitor.refresh} />;
  }
  if (!m) {
    return (
      <div aria-busy>
        <div className="skeleton h-8 w-64" />
        <div className="skeleton mt-3 h-4 w-80" />
        <div className="skeleton mt-8 h-64 w-full" />
      </div>
    );
  }

  const view = viewState({ ...m, lastCheckedAt: results.data?.[0]?.checkedAt ?? null });
  const cert = m.type === "http" ? certificateStatus(m.certExpiresAt) : null;
  const windowMs = WINDOWS.find((w) => w.id === win)!.ms;

  async function patch(body: Partial<Pick<Monitor, "isActive" | "isPublic">>) {
    setActionError(undefined);
    try {
      await api(`/api/monitors/${id}`, { method: "PATCH", json: body });
      monitor.refresh();
    } catch (err) {
      setActionError(describeError(err, "update this monitor"));
    }
  }

  async function remove() {
    setActionError(undefined);
    try {
      await api(`/api/monitors/${id}`, { method: "DELETE" });
      router.push("/monitors");
    } catch (err) {
      setActionError(describeError(err, "delete this monitor"));
    }
  }

  return (
    <>
      <Link href="/monitors" className="inline-flex min-h-11 items-center gap-1 text-sm text-[var(--ink-2)] hover:text-[var(--ink)]">
        <ChevronLeft aria-hidden className="size-4" /> Monitors
      </Link>

      <div className="mt-1 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl break-words">{m.name}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
            <StatusLabel view={view} />
            {m.type === "http" ? (
              <a href={m.url} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center gap-1 text-sm text-[var(--ink-2)] underline underline-offset-4 hover:text-[var(--ink)]">
                {m.url.replace(/^https?:\/\//, "")}
                <ExternalLink aria-hidden className="size-3.5" />
              </a>
            ) : (
              <span className="text-sm text-[var(--ink-2)]">{m.url.replace(/^tcp:\/\//, "")}</span>
            )}
            <span className="text-sm text-[var(--ink-2)]">Checked every {intervalLabel(m.intervalSeconds).toLowerCase()}</span>
            {cert && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-sm",
                  cert.tone === "ok" ? "text-[var(--ink-2)]" : cert.tone === "warn" ? "font-medium text-[var(--warn-text)]" : "font-medium text-[var(--bad-text)]",
                )}
              >
                {cert.tone === "ok" ? <ShieldCheck aria-hidden className="size-4" /> : <ShieldAlert aria-hidden className="size-4" />}
                {cert.text} ({cert.date})
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link href={`/monitors/${m.id}/edit`}>
              <Pencil aria-hidden /> Edit
            </Link>
          </Button>
          <Button variant="outline" onClick={() => patch({ isActive: !m.isActive })}>
            {m.isActive ? <><Pause aria-hidden /> Pause checks</> : <><Play aria-hidden /> Resume checks</>}
          </Button>
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="outline"><Trash2 aria-hidden /> Delete monitor</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogTitle>Delete {m.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently deletes the monitor, its check history and its incidents. This can't be undone.
              </AlertDialogDescription>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep monitor</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={remove}>Delete {m.name}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </div>

      {actionError && (
        <p role="alert" className="mt-4 rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">
          {actionError}
        </p>
      )}

      {/* One filter row scopes everything below it. */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Time range" className="inline-flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              aria-pressed={win === w.id}
              onClick={() => setWin(w.id)}
              className={cn(
                "min-h-11 rounded-[4px] px-3 text-sm font-medium md:min-h-8",
                win === w.id ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]",
              )}
            >
              {w.label}
            </button>
          ))}
        </div>
        <div className="flex min-h-11 items-center gap-3">
          <Label htmlFor="public-toggle" className="text-sm text-[var(--ink-2)]">Show on public status page</Label>
          <Switch id="public-toggle" checked={m.isPublic} onCheckedChange={(v) => patch({ isPublic: v })} />
        </div>
      </div>

      <section aria-label="Summary" className="panel mt-4 grid grid-cols-2 divide-[var(--line)] sm:grid-cols-5 sm:divide-x">
        <Figure label="Uptime" value={formatPct(stats.data?.uptime)} sub={stats.data ? `${stats.data.down} failed of ${stats.data.checks}` : ""} />
        <Figure label="Median (p50)" value={formatMs(stats.data?.p50)} />
        <Figure label="p95" value={formatMs(stats.data?.p95)} />
        <Figure label="p99" value={formatMs(stats.data?.p99)} />
        <Figure label="Checks" value={stats.data ? stats.data.checks.toLocaleString("en") : "—"} sub={stats.data ? "in this period" : ""} />
      </section>

      <section className="panel mt-4 p-4 md:p-6" aria-labelledby="rt-title">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 id="rt-title" className="text-base">Response time</h2>
          <Button variant="ghost" size="sm" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
            {asTable ? "Show chart" : "Show table"}
          </Button>
        </div>
        {series.error && !series.data ? (
          <ErrorPanel error={series.error} doing="load response times" onRetry={series.refresh} />
        ) : !series.data ? (
          <div className="skeleton h-[280px] w-full" aria-hidden />
        ) : asTable ? (
          <LatencyTable points={series.data.points} />
        ) : (
          <LatencyChart points={series.data.points} windowMs={windowMs} bucketSeconds={series.data.bucketSeconds} dimmed={series.refreshing} />
        )}
        <p className="mt-2 text-xs text-[var(--ink-3)]">Percentiles use successful checks only. Failed checks are marked along the bottom.</p>
      </section>

      {/* Side by side only when the content area itself is wide; next to the sidebar a 1024px window
          left each panel about 370px, which wrapped every check result over three lines. */}
      <div className="@container mt-4">
        <div className="grid gap-4 @4xl:grid-cols-2">
          <section className="panel overflow-hidden" aria-labelledby="inc-title">
            <h2 id="inc-title" className="px-4 pt-4 pb-2 text-base">Incidents</h2>
            {!incidents.data ? (
              <div className="skeleton m-4 h-16" aria-hidden />
            ) : incidents.data.length === 0 ? (
              <EmptyState title="No incidents" body="This monitor hasn't had a confirmed outage." />
            ) : (
              <ul>
                {incidents.data.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-[var(--line)] px-4 py-3">
                    <div>
                      <span className={cn("text-sm font-medium", i.resolvedAt ? "text-[var(--ink-2)]" : "text-[var(--bad-text)]")}>
                        {i.resolvedAt ? "Resolved" : "Open"}
                      </span>
                      <span className="ml-2 text-sm">{describeCheckError(i.cause) || "Unknown cause"}</span>
                    </div>
                    <div className="num text-sm text-[var(--ink-2)]">
                      {formatDateTime(i.startedAt)}, {formatDuration((i.resolvedAt ? new Date(i.resolvedAt).getTime() : Date.now()) - new Date(i.startedAt).getTime())}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
  
          <section className="panel overflow-hidden" aria-labelledby="chk-title">
            <h2 id="chk-title" className="px-4 pt-4 pb-2 text-base">Recent checks</h2>
            {!results.data ? (
              <div className="skeleton m-4 h-16" aria-hidden />
            ) : results.data.length === 0 ? (
              <EmptyState title="No checks yet" body="The first check runs within a few seconds of creating the monitor." />
            ) : (
              <div className="max-h-96 overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-[var(--surface)] text-left text-xs text-[var(--ink-2)]">
                    <tr>
                      <th className="px-4 py-2 font-medium">When</th>
                      <th className="px-4 py-2 font-medium">Result</th>
                      <th className="px-4 py-2 text-right font-medium">Response</th>
                    </tr>
                  </thead>
                  <tbody>
                    {results.data.map((r) => (
                      <tr key={r.checkedAt} className="border-t border-[var(--line)]">
                        <td className="num px-4 py-2 whitespace-nowrap text-[var(--ink-2)]">{relativeTime(r.checkedAt)}</td>
                        <td className="px-4 py-2">
                          {r.status === "up" ? (
                            <span className="text-[var(--good-text)]">Up{r.statusCode ? `, ${r.statusCode}` : ""}</span>
                          ) : (
                            <span className="text-[var(--bad-text)]">Down, {describeCheckError(r.error)}</span>
                          )}
                        </td>
                        <td className="num px-4 py-2 text-right">{formatMs(r.responseTimeMs)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

function Figure({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="border-t border-[var(--line)] px-4 py-4 first:border-t-0 sm:border-t-0">
      <div className="text-sm text-[var(--ink-2)]">{label}</div>
      <div className="num text-[2rem] leading-[1.2] font-semibold tracking-[-0.02em]">{value}</div>
      <div className="num min-h-4 text-xs text-[var(--ink-3)]">{sub}</div>
    </div>
  );
}
