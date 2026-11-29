"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Info, OctagonAlert, Search, TriangleAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LogTimeline } from "@/components/log-timeline";
import { EmptyState, ErrorPanel, RowSkeleton } from "@/components/states";
import { api, describeError } from "@/lib/api";
import { formatClock, formatDateTime, formatTime } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import type { LogEntry, LogLevel, LogsPage, Timeline } from "@/lib/types";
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
  const [older, setOlder] = useState<LogEntry[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState<string>();

  const filterQs = useMemo(() => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (service) p.set("service", service);
    if (level) p.set("level", level);
    return p;
  }, [q, service, level]);

  const listQs = useMemo(() => {
    const p = new URLSearchParams(filterQs);
    p.set("limit", "100");
    const from = range?.from ?? new Date(Date.now() - (win === "24h" ? 24 : 168) * 3600_000).toISOString();
    // Keep the window stable between polls: round to the minute so the query string only changes when it should.
    p.set("from", range ? from : from.slice(0, 16) + ":00.000Z");
    if (range) p.set("to", range.to);
    return p.toString();
  }, [filterQs, win, range]);

  const timelineQs = useMemo(() => {
    const p = new URLSearchParams(filterQs);
    p.set("window", win);
    return p.toString();
  }, [filterQs, win]);

  const services = useApi<string[]>("/api/logs/services");
  const page = useApi<LogsPage>(`/api/logs?${listQs}`, { interval: 15_000 });
  const timeline = useApi<Timeline>(`/api/logs/timeline?${timelineQs}`, { interval: 30_000 });

  // Any change of filters starts the list over.
  useEffect(() => {
    setOlder([]);
    setCursor(undefined);
    setMoreError(undefined);
  }, [listQs]);

  const entries = [...(page.data?.entries ?? []), ...older];
  const nextBefore = cursor === undefined ? page.data?.nextBefore ?? null : cursor;
  const filtered = !!(q || service || level || range);

  async function loadOlder() {
    if (!nextBefore) return;
    setMoreBusy(true);
    setMoreError(undefined);
    try {
      const p = new URLSearchParams(listQs);
      p.set("before", nextBefore);
      const more = await api<LogsPage>(`/api/logs?${p}`);
      setOlder((o) => [...o, ...more.entries]);
      setCursor(more.nextBefore);
    } catch (err) {
      setMoreError(describeError(err, "load older logs"));
    } finally {
      setMoreBusy(false);
    }
  }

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

      <div className="mt-6 grid gap-3 md:grid-cols-[minmax(0,1fr)_180px_200px_auto]">
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ink-3)]" />
          <label htmlFor="f-q" className="sr-only">Search logs</label>
          <Input id="f-q" type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder="Search messages, like card_declined" className="pl-9" autoComplete="off" spellCheck={false} />
        </div>
        <div>
          <label htmlFor="f-service" className="sr-only">Service</label>
          <select id="f-service" value={service} onChange={(e) => setService(e.target.value)} className={selectClass}>
            <option value="">All services</option>
            {(services.data ?? []).map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="f-level" className="sr-only">Level</label>
          <select id="f-level" value={level} onChange={(e) => setLevel(e.target.value)} className={selectClass}>
            {LEVEL_FILTERS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
          </select>
        </div>
        <div role="group" aria-label="Time window" className="inline-flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
          {(["24h", "7d"] as const).map((w) => (
            <button key={w} type="button" aria-pressed={win === w} onClick={() => { setWin(w); setRange(null); }}
              className={cn("min-h-11 flex-1 rounded-[4px] px-3 text-sm font-medium whitespace-nowrap md:min-h-8", win === w ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]")}>
              {w === "24h" ? "24 hours" : "7 days"}
            </button>
          ))}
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

      {range && (
        <p className="mt-3 flex flex-wrap items-center gap-2 text-sm text-[var(--ink-2)]">
          Showing {formatDateTime(range.from)} to {formatClock(range.to)}
          <Button variant="outline" size="sm" onClick={() => setRange(null)}><X aria-hidden /> Show the whole window</Button>
        </p>
      )}

      <div className="panel mt-4 overflow-hidden" aria-busy={page.loading}>
        {page.error && !page.data ? (
          <div className="p-4"><ErrorPanel error={page.error} doing="load logs" onRetry={page.refresh} /></div>
        ) : !page.data ? (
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
            <ul>
              {entries.map((e, i) => (
                <li key={`${e.ts}-${i}`} className="grid items-start gap-x-4 gap-y-1 border-t border-[var(--line)] px-4 py-3 first:border-t-0 md:grid-cols-[96px_104px_140px_minmax(0,1fr)]">
                  <time dateTime={e.ts} className="num text-sm text-[var(--ink-2)]" title={formatDateTime(e.ts)}>{formatTime(e.ts)}</time>
                  <LevelLabel level={e.level} />
                  <span className="truncate text-sm text-[var(--ink-2)]">{e.service}</span>
                  <div className="min-w-0">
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
              {nextBefore && (
                <Button variant="outline" onClick={loadOlder} aria-busy={moreBusy}>{moreBusy ? "Loading…" : "Load older"}</Button>
              )}
              {moreError && <span role="alert" className="text-sm text-[var(--bad-text)]">{moreError}</span>}
            </div>
          </>
        )}
      </div>
    </>
  );
}
