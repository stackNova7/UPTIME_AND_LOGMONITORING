"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState, ErrorPanel, RowSkeleton } from "@/components/states";
import { api, describeError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { describeCheckError, formatDateTime, formatDuration } from "@/lib/format";
import type { Incident, OverviewMonitor } from "@/lib/types";
import { cn } from "@/lib/utils";

type Scope = "open" | "all";

export default function IncidentsPage() {
  const [scope, setScope] = useState<Scope>("open");
  const [actionError, setActionError] = useState<string>();
  const incidents = useApi<Incident[]>(`/api/incidents?limit=200${scope === "open" ? "&open=true" : ""}`, { interval: 15_000 });
  const overview = useApi<{ monitors: OverviewMonitor[] }>("/api/overview");
  const names = useMemo(() => new Map((overview.data?.monitors ?? []).map((m) => [m.id, m.name])), [overview.data]);

  async function acknowledge(id: string) {
    setActionError(undefined);
    try {
      await api(`/api/incidents/${id}/acknowledge`, { method: "POST", json: {} });
      incidents.refresh();
    } catch (err) {
      setActionError(describeError(err, "acknowledge this incident"));
    }
  }

  const list = incidents.data;

  return (
    <>
      <h1 className="text-2xl">Incidents</h1>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
        An incident opens after a monitor fails several checks in a row, and closes once it passes again.
      </p>

      <div role="group" aria-label="Show" className="mt-6 inline-flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
        {(["open", "all"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={scope === s}
            onClick={() => setScope(s)}
            className={cn("min-h-11 rounded-[4px] px-3 text-sm font-medium md:min-h-8", scope === s ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]")}
          >
            {s === "open" ? "Open" : "All"}
          </button>
        ))}
      </div>

      {actionError && (
        <p role="alert" className="mt-4 rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">{actionError}</p>
      )}

      <div className="panel mt-4 overflow-hidden" aria-busy={incidents.loading}>
        {incidents.error && !list ? (
          <div className="p-4"><ErrorPanel error={incidents.error} doing="load incidents" onRetry={incidents.refresh} /></div>
        ) : !list ? (
          <RowSkeleton rows={3} />
        ) : list.length === 0 ? (
          scope === "open" ? (
            <EmptyState title="No open incidents" body="Everything is passing its checks. Incidents show up here when a monitor keeps failing.">
              <Button variant="outline" onClick={() => setScope("all")}>Show all incidents</Button>
            </EmptyState>
          ) : (
            <EmptyState title="No incidents yet" body="When a monitor fails several checks in a row, the outage is recorded here." />
          )
        ) : (
          <ul>
            {list.map((i) => {
              const end = i.resolvedAt ? new Date(i.resolvedAt).getTime() : Date.now();
              return (
                <li key={i.id} className="grid gap-x-4 gap-y-1 border-t border-[var(--line)] px-4 py-4 first:border-t-0 md:grid-cols-[96px_minmax(0,1fr)_200px_140px] md:items-center">
                  <span className={cn("text-sm font-medium", i.resolvedAt ? "text-[var(--ink-2)]" : "text-[var(--bad-text)]")}>
                    {i.resolvedAt ? "Resolved" : "Open"}
                  </span>
                  <div className="min-w-0">
                    <Link href={`/monitors/${i.monitorId}`} className="block truncate text-base font-medium underline decoration-[var(--line-strong)] underline-offset-4 hover:decoration-current">
                      {names.get(i.monitorId) ?? "Deleted monitor"}
                    </Link>
                    <div className="text-sm text-[var(--ink-2)]">{describeCheckError(i.cause) || "Unknown cause"}</div>
                  </div>
                  <div className="num text-sm text-[var(--ink-2)]">
                    <div>{formatDateTime(i.startedAt)}</div>
                    <div>{i.resolvedAt ? "Lasted" : "Down for"} {formatDuration(end - new Date(i.startedAt).getTime())}</div>
                  </div>
                  <div className="md:text-right">
                    {i.acknowledgedAt ? (
                      <span className="text-sm text-[var(--ink-2)]">Acknowledged</span>
                    ) : !i.resolvedAt ? (
                      <Button variant="outline" size="sm" onClick={() => acknowledge(i.id)}>Acknowledge</Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}
