"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Info, OctagonAlert, Play, Search, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LogTimeline } from "@/components/log-timeline";
import { LogSpikes } from "@/components/log-spikes";
import { EmptyState, ErrorPanel, RowSkeleton } from "@/components/states";
import { formatClock, formatDateTime, formatTime } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import { useLogFeed } from "@/lib/use-log-feed";
import type { LogLevel, Timeline } from "@/lib/types";
import { cn } from "@/lib/utils";

const selectClass =
  "min-h-11 w-full rounded-[var(--radius-control)] border border-input bg-[var(--surface)] px-3 py-2 text-base text-foreground md:min-h-9 md:text-sm";

const LEVEL_FILTERS = [
  { value: "", label: "All levels" },
  { value: "warn,error,fatal", label: "Warnings and errors" },
  { value: "error,fatal", label: "Errors only" },
] as const;

/** Level shown as icon plus word, never colour alone. */
function LevelLabel({ level }: { level: LogLevel }) {
  const spec: Record<LogLevel, { Icon: typeof Info; text: string; cls: string }> = {
    debug: { Icon: Info, text: "Debug", cls: "text-[var(--ink-3)]" },
    info: { Icon: Info, text: "Info", cls: "text-[var(--ink-2)]" },
    warn: { Icon: TriangleAlert, text: "Warning", cls: "text-[var(--warn-text)]" },
    error: { Icon: AlertCircle, text: "Error", cls: "text-[var(--bad-text)]" },
    fatal: { Icon: OctagonAlert, text: "Fatal", cls: "text-[var(--bad-text)]" },
  };
  const { Icon, text, cls } = spec[level];
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-sm font-medium", cls)}>
      <Icon aria-hidden className="size-4" /> {text}
    </span>
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export default function LogsPage() {
  const [text, setText] = useState("");
  const q = useDebounced(text.trim(), 300);
  const [service, setService] = useState("");
  const [level, setLevel] = useState("");
  const [win, setWin] = useState<"24h" | "7d">("24h");
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const [paused, setPaused] = useState(false);

  const filterQs = useMemo(() => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (service) p.set("service", service);
    if (level) p.set("level", level);
    return p;
  }, [q, service, level]);

  // The window start is fixed when the filters change, rounded to the minute, so the query string
  // only changes when it should.
  const windowQs = useMemo(() => {
    const p = new URLSearchParams(filterQs);
    const from = range?.from ?? new Date(Date.now() - (win === "24h" ? 24 : 168) * 3600_000).toISOString();
    p.set("from", range ? from : from.slice(0, 16) + ":00.000Z");
    if (range) p.set("to", range.to);
    return p;
  }, [filterQs, win, range]);
  const listQs = useMemo(() => {
    const p = new URLSearchParams(windowQs);
    p.set("limit", "100");
    return p.toString();
  }, [windowQs]);
  const tailQs = useMemo(() => windowQs.toString(), [windowQs]);

  const timelineQs = useMemo(() => {
    const p = new URLSearchParams(filterQs);
    p.set("window", win);
    return p.toString();
  }, [filterQs, win]);

  const services = useApi<string[]>("/api/logs/services");
  const timeline = useApi<Timeline>(`/api/logs/timeline?${timelineQs}`, { interval: 30_000 });
  // A picked bucket is a fixed stretch of the past, so there is nothing to tail.
  const live = !range && !paused;
  const feed = useLogFeed({ listQs, tailQs, live });
  const { entries } = feed;
  const filtered = !!(q || service || level || range);

  function clearFilters() {
    setText("");
    setService("");
    setLevel("");
    setRange(null);
  }

  const hasAny = (timeline.data?.buckets.some((b) => b.total > 0) ?? false) || entries.length > 0;

  return (
    <>
      <h1 className="text-2xl">Logs</h1>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
        Search what your services reported, next to the incidents they were part of.
      </p>

      {/* One row only when the content area is wide enough to leave the search box room to type. */}
      <div className="@container mt-6">
        {/* Visible labels on every filter, so search is recognisable even while typing. */}
        <div className="grid items-end gap-3 @lg:grid-cols-3 @4xl:grid-cols-[minmax(0,1fr)_180px_200px_auto]">
          <div className="space-y-1.5 @lg:col-span-full @4xl:col-span-1">
            <Label htmlFor="f-q">Search</Label>
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ink-3)]" />
              <Input id="f-q" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="card_declined, timeout" className="pl-9" autoComplete="off" spellCheck={false} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="f-service">Service</Label>
            <select id="f-service" value={service} onChange={(e) => setService(e.target.value)} className={selectClass}>
              <option value="">All services</option>
              {(services.data ?? []).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="f-level">Level</Label>
            <select id="f-level" value={level} onChange={(e) => setLevel(e.target.value)} className={selectClass}>
              {LEVEL_FILTERS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <span id="f-window" className="block text-sm leading-tight font-medium">Time window</span>
            <div role="group" aria-labelledby="f-window" className="flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
              {(["24h", "7d"] as const).map((w) => (
                <button key={w} type="button" aria-pressed={win === w} onClick={() => { setWin(w); setRange(null); }}
                  className={cn("min-h-11 flex-1 rounded-[4px] px-3 text-sm font-medium whitespace-nowrap md:min-h-8", win === w ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]")}>
                  {w === "24h" ? "24 hours" : "7 days"}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <section className="panel mt-4 p-4 md:p-6" aria-label="Log volume and incidents" aria-busy={timeline.loading}>
        {timeline.error && !timeline.data ? (
          <ErrorPanel error={timeline.error} doing="load the log timeline" onRetry={timeline.refresh} />
        ) : !timeline.data ? (
          <div className="skeleton h-[220px]" aria-hidden />
        ) : (
          <LogTimeline timeline={timeline.data} selected={range} onSelect={setRange} />
        )}
      </section>

      {(timeline.data?.spikes?.length ?? 0) > 0 && (
        <LogSpikes
          spikes={timeline.data!.spikes}
          onShow={(s) => {
            // The errors that set it off were in the window before it was detected.
            const from = new Date(new Date(s.startedAt).getTime() - s.windowMinutes * 60_000).toISOString();
            setService(s.service);
            setLevel("error,fatal");
            setRange({ from, to: s.resolvedAt ?? new Date().toISOString() });
            document.getElementById("entries-title")?.scrollIntoView({ block: "start" });
          }}
        />
      )}

      {range && (
        <p className="mt-3 flex flex-wrap items-center gap-2 text-sm text-[var(--ink-2)]">
          Showing {formatDateTime(range.from)} to {formatClock(range.to)}
          <Button variant="outline" size="sm" onClick={() => setRange(null)}><X aria-hidden /> Show the whole window</Button>
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <h2 id="entries-title" className="scroll-mt-16 text-base md:scroll-mt-4">Entries</h2>
        {range ? (
          <span className="text-sm text-[var(--ink-2)]">Live updates are off while a time range is picked</span>
        ) : (
          <Button variant="outline" size="sm" aria-pressed={!paused} onClick={() => setPaused((p) => !p)}>
            {paused ? <Play aria-hidden /> : <span aria-hidden className="live-dot" />}
            {paused ? "Paused, resume live" : "Live"}
          </Button>
        )}
      </div>

      <div className="panel mt-2 overflow-hidden" aria-busy={feed.loading}>
        {feed.error && feed.loading ? (
          <div className="p-4"><ErrorPanel error={feed.error} doing="load logs" onRetry={feed.retry} /></div>
        ) : feed.loading ? (
          <RowSkeleton rows={5} />
        ) : entries.length === 0 ? (
          filtered ? (
            <EmptyState title="No logs match your filters" body="Try broader terms, another service or a longer window.">
              <Button variant="outline" onClick={clearFilters}>Clear all filters</Button>
            </EmptyState>
          ) : !hasAny ? (
            <EmptyState title="No logs yet" body="Send logs from your services with an API key and they show up here, searchable and lined up with your incidents.">
              <Button asChild><Link href="/api-keys">Create API key</Link></Button>
            </EmptyState>
          ) : (
            <EmptyState title="Nothing in this window" body="Pick a longer window to see older logs." />
          )
        ) : (
          <>
            <ul aria-label="Log entries, newest first">
              {entries.map((e) => (
                <li key={e.id} className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 border-t border-[var(--line)] px-4 py-3 first:border-t-0 md:grid-cols-[96px_104px_140px_minmax(0,1fr)] md:items-start md:gap-x-4">
                  <time dateTime={e.ts} className="num text-sm text-[var(--ink-2)]" title={formatDateTime(e.ts)}>{formatTime(e.ts)}</time>
                  <LevelLabel level={e.level} />
                  <span className="truncate text-sm text-[var(--ink-2)]">{e.service}</span>
                  <div className="col-span-full min-w-0 md:col-span-1">
                    <p className="text-sm break-words whitespace-pre-wrap">{e.message}</p>
                    {Object.keys(e.attrs).length > 0 && (
                      <details className="mt-1">
                        <summary className="min-h-8 cursor-pointer text-sm text-[var(--brand)] underline underline-offset-4">Details</summary>
                        <pre className="num mt-1 max-h-60 overflow-auto rounded-[var(--radius-control)] bg-[var(--wash)] p-3 text-sm whitespace-pre-wrap break-words">{JSON.stringify(e.attrs, null, 2)}</pre>
                      </details>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-3 border-t border-[var(--line)] px-4 py-3">
              <span className="num text-sm text-[var(--ink-2)]">{entries.length.toLocaleString("en")} {entries.length === 1 ? "entry" : "entries"} shown, newest first</span>
              {feed.hasOlder && (
                <Button variant="outline" onClick={feed.loadOlder} aria-busy={feed.olderBusy}>{feed.olderBusy ? "Loading…" : "Load older"}</Button>
              )}
              {feed.olderError && <span role="alert" className="text-sm text-[var(--bad-text)]">{feed.olderError}</span>}
            </div>
          </>
        )}
      </div>
    </>
  );
}
