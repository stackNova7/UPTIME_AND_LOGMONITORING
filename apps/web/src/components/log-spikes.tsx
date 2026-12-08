"use client";

import { TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatClock, formatDateTime } from "@/lib/format";
import type { TimelineSpike } from "@/lib/types";
import { cn } from "@/lib/utils";

/** "about 3 normally", or "almost none normally" when the usual rate rounds to zero. */
function normally(perWindow: number): string {
  return perWindow < 0.5 ? "almost none normally" : `about ${Math.round(perWindow)} normally`;
}

/**
 * Error spikes in the window, newest first: a service suddenly logging far more errors than it
 * did in the hour before. Ongoing ones are marked with words as well as colour. "Show these
 * errors" narrows the log list to that service's errors over the spike.
 */
export function LogSpikes({ spikes, onShow }: { spikes: TimelineSpike[]; onShow: (spike: TimelineSpike) => void }) {
  return (
    <section className="panel mt-4 overflow-hidden" aria-labelledby="spikes-title">
      <h2 id="spikes-title" className="px-4 pt-4 pb-2 text-base">
        Error spikes
      </h2>
      <ul>
        {spikes.map((s) => {
          const ongoing = !s.resolvedAt;
          return (
            <li key={s.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-t border-[var(--line)] px-4 py-3">
              {/* Full width on phones, so the button drops below instead of squeezing the text. */}
              <div className="min-w-0 basis-full sm:basis-0 sm:flex-1">
                <p className="flex flex-wrap items-center gap-x-2 text-sm">
                  <TriangleAlert aria-hidden className={cn("size-4 shrink-0", ongoing ? "text-[var(--bad-text)]" : "text-[var(--ink-3)]")} />
                  <span className="font-medium">{s.service}</span>
                  <span className={ongoing ? "font-medium text-[var(--bad-text)]" : "text-[var(--ink-2)]"}>{ongoing ? "Ongoing" : "Ended"}</span>
                </p>
                <p className="num mt-0.5 text-sm text-[var(--ink-2)]">
                  {s.errors} errors in {s.windowMinutes} min, {normally(s.normalPerWindow)}; peak {s.peakErrors}.{" "}
                  {formatDateTime(s.startedAt)}
                  {s.resolvedAt ? ` to ${formatClock(s.resolvedAt)}` : ", still going"}
                </p>
                {s.samples[0] && (
                  <p className="mt-0.5 truncate text-sm text-[var(--ink-3)]" title={s.samples[0].message}>
                    Most frequent: {s.samples[0].message}
                  </p>
                )}
              </div>
              <Button variant="outline" size="sm" onClick={() => onShow(s)}>
                Show these errors
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
