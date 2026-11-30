"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { formatDateTime } from "@/lib/format";
import type { Timeline } from "@/lib/types";

const H = 220;
const M = { top: 34, right: 12, bottom: 28, left: 40 };

function niceMax(v: number): { max: number; step: number } {
  const target = Math.max(v, 4) / 4;
  const pow = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= target) ?? pow * 10;
  return { max: Math.ceil(Math.max(v, 4) / step) * step, step };
}

/**
 * Log volume per time bucket with incidents shaded behind it, so a spike can be read against an
 * outage. Errors sit on the baseline in the status colour and everything else stacks above in the
 * first series colour; incidents carry an icon and the monitor's name, never colour alone.
 * Clicking a bucket, or moving to it with the arrow keys and pressing Enter, narrows the log list
 * to it. The table view carries the same numbers.
 */
export function LogTimeline({
  timeline,
  selected,
  onSelect,
}: {
  timeline: Timeline;
  selected: { from: string; to: string } | null;
  onSelect: (range: { from: string; to: string } | null) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(280, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(280, el.clientWidth));
    return () => ro.disconnect();
  }, [table]);

  const { buckets, incidents, bucketSeconds } = timeline;
  const plotW = width - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const bucketMs = bucketSeconds * 1000;

  const geo = useMemo(() => {
    const first = buckets.length ? new Date(buckets[0]!.t).getTime() : Date.now() - bucketMs;
    const last = buckets.length ? new Date(buckets[buckets.length - 1]!.t).getTime() + bucketMs : Date.now();
    const span = last - first;
    const peak = Math.max(0, ...buckets.map((b) => b.total));
    const { max, step } = niceMax(peak);
    const x = (ms: number) => M.left + ((ms - first) / span) * plotW;
    const y = (v: number) => M.top + plotH - (v / max) * plotH;
    const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
    // Ticks land on clean local boundaries: every 6 hours for a day (12 when narrow, or the labels
    // overlap), every day (or every other day when narrow) for a week.
    const stepMs = timeline.window === "24h" ? (width < 520 ? 12 : 6) * 3600_000 : (width < 520 ? 2 : 1) * 24 * 3600_000;
    const cursor = new Date(first);
    cursor.setMinutes(0, 0, 0);
    if (timeline.window === "7d") cursor.setHours(0);
    else cursor.setHours(Math.ceil(cursor.getHours() / 6) * 6);
    const xTicks: number[] = [];
    for (let t = cursor.getTime(); t <= last; t += stepMs) if (t >= first) xTicks.push(t);
    return { first, last, span, x, y, ticks, xTicks };
  }, [buckets, bucketMs, plotW, plotH, width, timeline.window]);

  const barW = Math.max(1, plotW / Math.max(1, buckets.length) - 1.5);
  // Midnight ticks on the 24 hour axis show the date, so the two ends of the axis are never the same label.
  const fmtTick = (ms: number) =>
    timeline.window === "24h" && new Date(ms).getHours() !== 0
      ? new Date(ms).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" })
      : new Date(ms).toLocaleDateString("en", { month: "short", day: "numeric" });
  const total = buckets.reduce((n, b) => n + b.total, 0);
  const errors = buckets.reduce((n, b) => n + b.errors, 0);

  // Incidents that overlap horizontally get their labels on separate lines.
  const labelRows = incidents.map((inc, i) => {
    const start = Math.max(geo.first, new Date(inc.startedAt).getTime());
    let row = 0;
    for (let j = 0; j < i; j++) {
      const other = incidents[j]!;
      const otherEnd = other.resolvedAt ? new Date(other.resolvedAt).getTime() : Date.now();
      if (new Date(other.startedAt).getTime() <= start + geo.span * 0.2 && otherEnd >= start - geo.span * 0.2 && row === 0) row = 1;
    }
    return row;
  });

  const hovered = hover !== null ? buckets[hover] : undefined;

  function toggle(i: number) {
    const b = buckets[i];
    if (!b?.total) return;
    const to = new Date(new Date(b.t).getTime() + bucketMs).toISOString();
    onSelect(selected && selected.from === b.t ? null : { from: b.t, to });
  }

  // Keyboard: the chart is one tab stop that works like a slider over the time slots.
  function onKey(e: React.KeyboardEvent) {
    if (!buckets.length) return;
    const cur = hover ?? buckets.length - 1;
    const move: Record<string, number> = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: buckets.length - 1, PageUp: cur - 4, PageDown: cur + 4 };
    if (e.key in move) setHover(Math.min(buckets.length - 1, Math.max(0, move[e.key]!)));
    else if (e.key === "Enter" || e.key === " ") toggle(cur);
    else if (e.key === "Escape" && selected) onSelect(null);
    else return;
    e.preventDefault();
  }

  const describe = (b: (typeof buckets)[number]) =>
    `${formatDateTime(b.t)}: ${b.total.toLocaleString("en")} logs, ${b.errors.toLocaleString("en")} errors`;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[var(--ink-2)]" aria-label="Legend">
          <li className="flex items-center gap-2"><span aria-hidden className="inline-block h-3 w-3 rounded-[2px]" style={{ background: "var(--series-1)" }} />All other logs</li>
          <li className="flex items-center gap-2"><span aria-hidden className="inline-block h-3 w-3 rounded-[2px]" style={{ background: "var(--bad)" }} />Errors</li>
          <li className="flex items-center gap-2"><span aria-hidden className="inline-block h-3 w-3 rounded-[2px] border border-[var(--bad)]" style={{ background: "color-mix(in srgb, var(--bad) 14%, transparent)" }} />Incident</li>
        </ul>
        <button type="button" onClick={() => setTable((t) => !t)} aria-pressed={table} className="min-h-11 px-1 text-sm font-medium text-[var(--brand)] underline underline-offset-4 md:min-h-8">
          {table ? "Show chart" : "Show table"}
        </button>
      </div>

      {table ? (
        <div className="mt-3 max-h-72 overflow-auto rounded-[var(--radius-control)] border border-[var(--line)]">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Log volume per {Math.round(bucketSeconds / 60)} minutes</caption>
            <thead className="sticky top-0 bg-[var(--surface)] text-[var(--ink-2)]">
              <tr><th scope="col" className="px-3 py-2 font-medium">Time</th><th scope="col" className="px-3 py-2 text-right font-medium">Logs</th><th scope="col" className="px-3 py-2 text-right font-medium">Errors</th></tr>
            </thead>
            <tbody>
              {buckets.filter((b) => b.total > 0).map((b) => (
                <tr key={b.t} className="border-t border-[var(--line)]">
                  <td className="num px-3 py-2">{formatDateTime(b.t)}</td>
                  <td className="num px-3 py-2 text-right">{b.total.toLocaleString("en")}</td>
                  <td className="num px-3 py-2 text-right">{b.errors.toLocaleString("en")}</td>
                </tr>
              ))}
              {total === 0 && <tr><td colSpan={3} className="px-3 py-4 text-[var(--ink-2)]">No logs in this window.</td></tr>}
            </tbody>
          </table>
        </div>
      ) : (
        <div ref={wrap} className="relative mt-2">
          <svg
            width={width}
            height={H}
            role="slider"
            tabIndex={0}
            aria-label={`Log volume: ${total.toLocaleString("en")} logs, ${errors.toLocaleString("en")} errors, ${incidents.length} incidents in this window. Arrow keys move between time slots, Enter shows that slot's logs, Escape shows the whole window.`}
            aria-valuemin={0}
            aria-valuemax={Math.max(0, buckets.length - 1)}
            aria-valuenow={hover ?? Math.max(0, buckets.length - 1)}
            aria-valuetext={hovered ? describe(hovered) : buckets.length ? describe(buckets[buckets.length - 1]!) : "No data"}
            className="rounded-[var(--radius-control)] outline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--brand)]"
            onKeyDown={onKey}
            onFocus={() => setHover((h) => h ?? (buckets.length ? buckets.length - 1 : null))}
            onBlur={() => setHover(null)}
            onMouseLeave={() => setHover(null)}
          >
            {geo.ticks.map((t) => (
              <g key={t}>
                <line x1={M.left} x2={width - M.right} y1={geo.y(t)} y2={geo.y(t)} stroke="var(--grid)" />
                <text x={M.left - 8} y={geo.y(t) + 4} textAnchor="end" fontSize={12} fill="var(--ink-3)" className="num">{t.toLocaleString("en")}</text>
              </g>
            ))}
            <line x1={M.left} x2={width - M.right} y1={geo.y(0)} y2={geo.y(0)} stroke="var(--axis)" />

            {incidents.map((inc, i) => {
              const s = Math.max(geo.first, new Date(inc.startedAt).getTime());
              const e = Math.min(geo.last, inc.resolvedAt ? new Date(inc.resolvedAt).getTime() : Date.now());
              const x0 = geo.x(s);
              const w = Math.max(2, geo.x(e) - x0);
              const ly = 12 + labelRows[i]! * 14;
              const labelW = 22 + inc.monitorName.length * 6.8 + 36; // icon, name, " down"
              // Not enough room to the right of the band's start: put the label on its left side, right-aligned to it.
              const flip = width - M.right - x0 < labelW;
              const lx = flip ? Math.max(M.left, x0 - 6 - labelW) : x0 + 4;
              return (
                <g key={inc.id}>
                  <rect x={x0} y={M.top} width={w} height={plotH} fill="color-mix(in srgb, var(--bad) 14%, transparent)" />
                  <line x1={x0} x2={x0} y1={M.top - 4} y2={geo.y(0)} stroke="var(--bad)" strokeWidth={1.5} strokeDasharray="3 3" />
                  <svg x={lx} y={ly - 10} width={labelW} height={14} overflow="visible">
                    <path d="M7 1.5 13 12H1z" fill="none" stroke="var(--bad-text)" strokeWidth={1.5} strokeLinejoin="round" />
                    <text x={18} y={11} fontSize={12} fontWeight={500} fill="var(--bad-text)">{inc.monitorName} down</text>
                  </svg>
                </g>
              );
            })}

            {buckets.map((b) => {
              const bx = geo.x(new Date(b.t).getTime()) + 0.75;
              const hErr = (b.errors / Math.max(1, geo.ticks[geo.ticks.length - 1]!)) * plotH;
              const hRest = ((b.total - b.errors) / Math.max(1, geo.ticks[geo.ticks.length - 1]!)) * plotH;
              const inRange = selected && b.t >= selected.from && b.t < selected.to;
              return (
                <g key={b.t} opacity={selected && !inRange ? 0.35 : 1}>
                  {b.errors > 0 && <rect x={bx} y={geo.y(0) - hErr} width={barW} height={hErr} fill="var(--bad)" />}
                  {b.total - b.errors > 0 && <rect x={bx} y={geo.y(0) - hErr - hRest - (b.errors > 0 ? 1 : 0)} width={barW} height={hRest} fill="var(--series-1)" rx={1} />}
                </g>
              );
            })}

            {/* Full-height hit areas, wider than the marks themselves. */}
            {buckets.map((b, i) => (
              <rect
                key={b.t}
                x={geo.x(new Date(b.t).getTime())}
                y={M.top}
                width={Math.max(2, plotW / buckets.length)}
                height={plotH}
                fill="transparent"
                style={{ cursor: b.total ? "pointer" : "default" }}
                onMouseEnter={() => setHover(i)}
                onClick={() => toggle(i)}
              />
            ))}

            {/* Marks the slot under the pointer or keyboard focus. */}
            {hovered && (
              <rect
                x={geo.x(new Date(hovered.t).getTime())}
                y={M.top}
                width={Math.max(2, plotW / buckets.length)}
                height={plotH}
                fill="none"
                stroke="var(--ink-2)"
                strokeWidth={1}
                pointerEvents="none"
              />
            )}

            {geo.xTicks.map((t, i) => (
              <text key={i} x={geo.x(t)} y={H - 8} textAnchor={geo.x(t) > width - 36 ? "end" : geo.x(t) < M.left + 24 ? "start" : "middle"} fontSize={12} fill="var(--ink-3)" className="num">{fmtTick(t)}</text>
            ))}
          </svg>

          {hovered && hover !== null && (
            <div
              aria-hidden
              className="pointer-events-none absolute z-10 rounded-[var(--radius-control)] border border-[var(--line-strong)] bg-[var(--overlay)] px-3 py-2 text-sm shadow-[var(--shadow-overlay)]"
              style={{ left: Math.min(Math.max(8, geo.x(new Date(hovered.t).getTime()) - 70), width - 160), top: 4 }}
            >
              <div className="num font-medium">{formatDateTime(hovered.t)}</div>
              <div className="num text-[var(--ink-2)]">{hovered.total.toLocaleString("en")} logs, {hovered.errors.toLocaleString("en")} errors</div>
              {hovered.total > 0 && <div className="text-[var(--ink-2)]">Click or press Enter to show these</div>}
            </div>
          )}
        </div>
      )}
      {incidents.length > 0 && table && (
        <ul className="mt-3 text-sm text-[var(--ink-2)]">
          {incidents.map((i) => (
            <li key={i.id}>{i.monitorName} was down from {formatDateTime(i.startedAt)}{i.resolvedAt ? ` to ${formatDateTime(i.resolvedAt)}` : " and still is"}.</li>
          ))}
        </ul>
      )}
    </div>
  );
}
