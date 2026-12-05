"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Plus, Search, ShieldAlert, X } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PulseTape } from "@/components/pulse-tape";
import { StatusLabel } from "@/components/status-label";
import { EmptyState, ErrorPanel, RowSkeleton } from "@/components/states";
import { useApi } from "@/lib/use-api";
import { certificateStatus, formatMs, formatPct, intervalLabel, relativeTime } from "@/lib/format";
import { viewState, type MonitorView, type OverviewMonitor } from "@/lib/types";
import { cn } from "@/lib/utils";

type Filter = "all" | "down" | "paused";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "down", label: "Down" },
  { id: "paused", label: "Paused" },
];
const ORDER: Record<MonitorView, number> = { down: 0, waiting: 1, up: 2, paused: 3 };

/** Show a skeleton only if loading takes longer than a blink. */
function useDelayed(active: boolean, ms = 150) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!active) return setOn(false);
    const t = setTimeout(() => setOn(true), ms);
    return () => clearTimeout(t);
  }, [active, ms]);
  return on;
}

// Columns switch on by the panel's own width, not the viewport's: next to the sidebar a 768px window leaves
// the panel far too narrow for them, and the monitor name column collapsed to nothing.
const GRID = "@3xl:grid @3xl:grid-cols-[168px_minmax(0,1fr)_minmax(220px,300px)_88px_96px_16px] @3xl:items-center @3xl:gap-x-4";

export default function MonitorsPage() {
  const { data, error, loading, refresh } = useApi<{ monitors: OverviewMonitor[] }>("/api/overview", { interval: 30_000, live: true });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const showSkeleton = useDelayed(loading);

  const all = useMemo(() => data?.monitors ?? [], [data]);
  const down = all.filter((m) => viewState(m) === "down").length;

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all
      .filter((m) => (filter === "down" ? viewState(m) === "down" : filter === "paused" ? !m.isActive : true))
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.url.toLowerCase().includes(q))
      .sort((a, b) => ORDER[viewState(a)] - ORDER[viewState(b)] || a.name.localeCompare(b.name));
  }, [all, query, filter]);

  const filtering = query.trim() !== "" || filter !== "all";
  const summary = !data
    ? " "
    : all.length === 0
      ? "Nothing is being checked yet."
      : down > 0
        ? `${down} of ${all.length} ${all.length === 1 ? "monitor is" : "monitors are"} down.`
        : `All ${all.length} ${all.length === 1 ? "monitor is" : "monitors are"} up.`;

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl">Monitors</h1>
          <p className={cn("mt-1 text-sm", down > 0 ? "font-medium text-[var(--bad-text)]" : "text-[var(--ink-2)]")}>{summary}</p>
        </div>
        <Link href="/monitors/new" className={buttonVariants()}>
          <Plus aria-hidden /> Add monitor
        </Link>
      </div>

      {/* Each control carries a visible label, so search is recognisable even while typing. */}
      <div className="mt-6 flex flex-wrap items-end gap-3">
        <div className="w-full space-y-1.5 sm:max-w-sm">
          <Label htmlFor="m-search">Search</Label>
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ink-2)]" />
            <Input
              id="m-search"
              type="search"
              placeholder="checkout, example.com"
              className="pl-9"
              autoComplete="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        <div className="space-y-1.5">
          <span id="m-status" className="block text-sm leading-tight font-medium">Status</span>
          <div role="group" aria-labelledby="m-status" className="inline-flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
                className={cn(
                  "min-h-11 rounded-[4px] px-3 text-sm font-medium md:min-h-8",
                  filter === f.id ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="@container panel mt-4 overflow-hidden" role="table" aria-label="Monitors" aria-busy={loading}>
        <div role="rowgroup" className={cn("hidden border-b border-[var(--line)] px-4 py-2 text-xs font-medium text-[var(--ink-2)]", GRID)}>
          <div role="row" className="contents">
            <span role="columnheader">Status</span>
            <span role="columnheader">Monitor</span>
            <span role="columnheader">Last 60 checks</span>
            <span role="columnheader" className="text-right">Uptime 24h</span>
            <span role="columnheader" className="text-right">Response</span>
            <span />
          </div>
        </div>

        <div role="rowgroup">
          {error && !data ? (
            <div className="p-4"><ErrorPanel error={error} doing="load your monitors" onRetry={refresh} /></div>
          ) : loading ? (
            showSkeleton ? <RowSkeleton /> : <div className="h-48" />
          ) : rows.length === 0 ? (
            filtering ? (
              <EmptyState title="No monitors match your filters" body="Try a different search, or show every monitor.">
                <Button variant="outline" onClick={() => { setQuery(""); setFilter("all"); }}>
                  <X aria-hidden /> Clear all filters
                </Button>
                <Link href="/monitors/new" className={buttonVariants()}>Add monitor</Link>
              </EmptyState>
            ) : (
              <EmptyState title="No monitors yet" body="Add a monitor to check a site or service on a schedule. You'll get an alert when it goes down.">
                <Link href="/monitors/new" className={buttonVariants()}><Plus aria-hidden /> Add monitor</Link>
              </EmptyState>
            )
          ) : (
            rows.map((m) => <MonitorRow key={m.id} m={m} />)
          )}
        </div>
      </div>
    </>
  );
}

function MonitorRow({ m }: { m: OverviewMonitor }) {
  const view = viewState(m);
  const cert = m.type === "http" ? certificateStatus(m.certExpiresAt) : null;
  return (
    <div role="row" className={cn("row-link relative border-t border-[var(--line)] px-4 py-3 first:border-t-0", GRID)}>
      <div role="cell" className="mb-1 @3xl:mb-0">
        <StatusLabel view={view} />
      </div>
      <div role="cell" className="min-w-0">
        <Link
          href={`/monitors/${m.id}`}
          className="block truncate text-base font-medium after:absolute after:inset-0 after:content-['']"
        >
          {m.name}
        </Link>
        <div className="truncate text-sm text-[var(--ink-2)]">
          {m.url.replace(/^https?:\/\//, "")}
        </div>
        {cert && cert.tone !== "ok" && (
          <div className={cn("inline-flex items-center gap-1 text-xs font-medium", cert.tone === "warn" ? "text-[var(--warn-text)]" : "text-[var(--bad-text)]")} title={`${cert.text} (${cert.date})`}>
            <ShieldAlert aria-hidden className="size-3.5" /> {cert.text}
          </div>
        )}
        <div className="text-xs text-[var(--ink-3)]">
          Every {intervalLabel(m.intervalSeconds).toLowerCase()}, checked {relativeTime(m.lastCheckedAt)}
        </div>
      </div>
      <div role="cell" className="relative z-10 my-2 @3xl:my-0">
        <PulseTape ticks={m.ticks} />
      </div>
      <div role="cell" className="num flex justify-between text-sm @3xl:block @3xl:text-right">
        <span className="text-xs text-[var(--ink-2)] @3xl:hidden">Uptime 24h</span>
        {formatPct(m.uptime24h)}
      </div>
      <div role="cell" className="num flex justify-between text-sm @3xl:block @3xl:text-right">
        <span className="text-xs text-[var(--ink-2)] @3xl:hidden">Response</span>
        {view === "down" ? <span className="text-[var(--bad-text)]">Failing</span> : formatMs(m.lastResponseMs)}
      </div>
      <ChevronRight aria-hidden className="hidden size-4 text-[var(--ink-3)] @3xl:block" />
    </div>
  );
}
