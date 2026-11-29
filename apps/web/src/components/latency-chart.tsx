"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { SeriesPoint } from "@/lib/types";
import { formatMs } from "@/lib/format";

type Key = "p50" | "p95" | "p99";
// Fixed slot order, never cycled: p50 = series 1, p95 = series 2, p99 = series 3.
const SERIES: { key: Key; label: string; color: string }[] = [
  { key: "p50", label: "p50", color: "var(--series-1)" },
  { key: "p95", label: "p95", color: "var(--series-2)" },
  { key: "p99", label: "p99", color: "var(--series-3)" },
];

const H = 280;
const M = { top: 16, right: 92, bottom: 30, left: 48 };

function niceMax(v: number): { max: number; step: number } {
  const target = Math.max(v, 50) / 4;
  const pow = 10 ** Math.floor(Math.log10(target));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= target) ?? pow * 10;
  return { max: Math.ceil(Math.max(v, 50) / step) * step, step };
}

/**
 * Latency percentiles over time. Lines are 2px with round joins; the grid is hairline and recessive;
 * colours come from the validated series slots and are never the colour of any text. Series are
 * identified by a legend, by a direct label at each line's end, and by the table view.
 */
export function LatencyChart({
  points,
  windowMs,
  bucketSeconds,
  dimmed = false,
}: {
  points: SeriesPoint[];
  windowMs: number;
  bucketSeconds: number;
  dimmed?: boolean;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.max(280, el.clientWidth)));
    ro.observe(el);
    setWidth(Math.max(280, el.clientWidth));
    return () => ro.disconnect();
  }, []);

  const narrow = width < 520;
  const margin = { ...M, right: narrow ? 56 : M.right };
  const plotW = width - margin.left - margin.right;
  const plotH = H - margin.top - margin.bottom;

  const { x, y, yTicks, xTicks, tEnd } = useMemo(() => {
    const tEnd = Date.now();
    const tStart = tEnd - windowMs;
    const peak = Math.max(0, ...points.flatMap((p) => [p.p50, p.p95, p.p99].map((v) => v ?? 0)));
    const { max, step } = niceMax(peak);
    const x = (iso: string) => margin.left + ((new Date(iso).getTime() + (bucketSeconds * 1000) / 2 - tStart) / windowMs) * plotW;
    const y = (v: number) => margin.top + plotH - (v / max) * plotH;
    const yTicks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
    const tickCount = narrow ? 3 : 5;
    const xTicks = Array.from({ length: tickCount }, (_, i) => tStart + (windowMs * i) / (tickCount - 1));
    return { x, y, yTicks, xTicks, tEnd };
  }, [points, windowMs, bucketSeconds, plotW, plotH, margin.left, margin.top, narrow]);

  const fmtTick = (t: number) =>
    windowMs <= 24 * 3600_000
      ? new Date(t).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" })
      : new Date(t).toLocaleDateString("en", { month: "short", day: "numeric" });

  const pathFor = (key: Key) => {
    let d = "";
    let pen = false;
    for (const p of points) {
      const v = p[key];
      if (v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? "L" : "M"}${x(p.t).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  };

  // End-of-line labels with leader lines, nudged apart so converging lines stay readable.
  const labels = useMemo(() => {
    const ends = SERIES.map((s) => {
      const last = [...points].reverse().find((p) => p[s.key] !== null);
      return last ? { ...s, ex: x(last.t), ey: y(last[s.key] as number), value: last[s.key] as number } : null;
    }).filter((e): e is NonNullable<typeof e> => e !== null);
    const sorted = [...ends].sort((a, b) => a.ey - b.ey);
    let prev = -Infinity;
    return sorted.map((e) => {
      const ly = Math.max(e.ey, prev + 16);
      prev = ly;
      return { ...e, ly };
    });
  }, [points, x, y]);

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!points.length) return;
    const r = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * width;
    let best = 0;
    let bd = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(x(p.t) - px);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    setHover(best);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (!points.length) return;
    const cur = hover ?? points.length - 1;
    const next = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: 0, End: points.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setHover(Math.min(points.length - 1, Math.max(0, next)));
  };

  const hp = hover !== null ? points[hover] : undefined;
  const hx = hp ? x(hp.t) : 0;
  const tipLeft = hp ? (hx > width * 0.6 ? undefined : hx + 12) : 0;
  const tipRight = hp && hx > width * 0.6 ? width - hx + 12 : undefined;

  return (
    <div ref={wrap} className="relative" style={{ opacity: dimmed ? 0.6 : 1, transition: "opacity 150ms" }}>
      <ul className="mb-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-[var(--ink-2)]" aria-label="Legend">
        {SERIES.map((s) => (
          <li key={s.key} className="flex items-center gap-2">
            <svg width="16" height="4" aria-hidden><line x1="0" y1="2" x2="16" y2="2" stroke={s.color} strokeWidth="2" strokeLinecap="round" /></svg>
            {s.label}
          </li>
        ))}
        <li className="flex items-center gap-2">
          <svg width="4" height="12" aria-hidden><rect width="4" height="12" rx="1" fill="var(--bad)" /></svg>
          Failed checks
        </li>
      </ul>

      <svg
        width={width}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`Response time percentiles. ${points.length ? "Use arrow keys to step through time periods, or open the table view." : "No data yet."}`}
        className="block touch-pan-y"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
        onFocus={() => setHover((h) => h ?? (points.length ? points.length - 1 : null))}
        onBlur={() => setHover(null)}
        onKeyDown={onKey}
      >
        {yTicks.map((t) => (
          <g key={t}>
            <line x1={margin.left} x2={width - margin.right} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--grid)"} strokeWidth="1" />
            <text x={margin.left - 8} y={y(t)} dy="0.32em" textAnchor="end" fontSize="12" fill="var(--ink-2)" className="num">
              {t}
            </text>
          </g>
        ))}
        <text x={margin.left - 8} y={margin.top - 6} textAnchor="end" fontSize="12" fill="var(--ink-2)">ms</text>
        {xTicks.map((t, i) => (
          <text key={i} x={margin.left + ((t - (tEnd - windowMs)) / windowMs) * plotW} y={H - 8} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"} fontSize="12" fill="var(--ink-2)" className="num">
            {fmtTick(t)}
          </text>
        ))}

        {points.map((p) =>
          p.down > 0 ? <rect key={p.t} x={x(p.t) - 1.5} y={margin.top + plotH - 10} width={3} height={10} rx={1} fill="var(--bad)" /> : null,
        )}

        {SERIES.slice().reverse().map((s) => (
          <path key={s.key} d={pathFor(s.key)} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        ))}

        {labels.map((l) => (
          <g key={l.key}>
            <circle cx={l.ex} cy={l.ey} r={4} fill={l.color} stroke="var(--surface)" strokeWidth="2" />
            <path d={`M${l.ex + 5},${l.ey} L${width - margin.right + 6},${l.ly}`} stroke="var(--axis)" strokeWidth="1" fill="none" />
            <text x={width - margin.right + 10} y={l.ly} dy="0.32em" fontSize="12" fill="var(--ink)" className="num">
              {narrow ? l.label : `${l.label} ${formatMs(l.value)}`}
            </text>
          </g>
        ))}

        {hp && (
          <g pointerEvents="none">
            <line x1={hx} x2={hx} y1={margin.top} y2={margin.top + plotH} stroke="var(--axis)" strokeWidth="1" />
            {SERIES.map((s) =>
              hp[s.key] !== null ? <circle key={s.key} cx={hx} cy={y(hp[s.key] as number)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth="2" /> : null,
            )}
          </g>
        )}
      </svg>

      {points.length === 0 && (
        <p className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-sm text-[var(--ink-2)]">
          No checks in this period yet.
        </p>
      )}

      {hp && (
        <div
          role="status"
          className="pointer-events-none absolute z-10 w-max rounded-[var(--radius-control)] border border-[var(--line-strong)] bg-[var(--overlay)] px-3 py-2 text-sm shadow-[var(--shadow-overlay)]"
          style={{ top: 48, left: tipLeft, right: tipRight }}
        >
          <div className="num text-xs text-[var(--ink-2)]">
            {new Date(hp.t).toLocaleString("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
          </div>
          {[...SERIES].reverse().map((s) => (
            <div key={s.key} className="mt-1 flex items-center gap-2">
              <svg width="12" height="4" aria-hidden><line x1="0" y1="2" x2="12" y2="2" stroke={s.color} strokeWidth="2" strokeLinecap="round" /></svg>
              <span className="num font-semibold">{formatMs(hp[s.key])}</span>
              <span className="text-[var(--ink-2)]">{s.label}</span>
            </div>
          ))}
          <div className="num mt-1 text-xs text-[var(--ink-2)]">
            {hp.up + hp.down} checks{hp.down > 0 ? `, ${hp.down} failed` : ""}
          </div>
        </div>
      )}
    </div>
  );
}

/** The same data as a table: every value the chart shows is reachable without hover. */
export function LatencyTable({ points }: { points: SeriesPoint[] }) {
  const rows = [...points].reverse();
  return (
    <div className="max-h-80 overflow-auto rounded-[var(--radius-control)] border border-[var(--line)]">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-[var(--surface)] text-left text-xs text-[var(--ink-2)]">
          <tr>
            <th className="px-3 py-2 font-medium">Period start</th>
            <th className="px-3 py-2 text-right font-medium">p50</th>
            <th className="px-3 py-2 text-right font-medium">p95</th>
            <th className="px-3 py-2 text-right font-medium">p99</th>
            <th className="px-3 py-2 text-right font-medium">Checks</th>
            <th className="px-3 py-2 text-right font-medium">Failed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <tr key={p.t} className="border-t border-[var(--line)]">
              <td className="num px-3 py-2">{new Date(p.t).toLocaleString("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</td>
              <td className="num px-3 py-2 text-right">{formatMs(p.p50)}</td>
              <td className="num px-3 py-2 text-right">{formatMs(p.p95)}</td>
              <td className="num px-3 py-2 text-right">{formatMs(p.p99)}</td>
              <td className="num px-3 py-2 text-right">{p.up + p.down}</td>
              <td className="num px-3 py-2 text-right">{p.down}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
