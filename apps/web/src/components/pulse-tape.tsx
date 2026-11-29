"use client";

import { useMemo, useState } from "react";
import type { Tick } from "@/lib/types";
import { formatMs, formatTime } from "@/lib/format";

const SLOTS = 60;
const W = 240;
const H = 28;
const SLOT_W = W / SLOTS;
const BAR_W = SLOT_W - 1;

/**
 * The last 60 checks as a strip of bars. Height is response time, scaled to the monitor's own
 * slow end; a failed check is always full height in the failure colour, so an outage reads before
 * any number does. Hover or arrow keys inspect a single check.
 */
export function PulseTape({ ticks, className = "" }: { ticks: Tick[]; className?: string }) {
  const [active, setActive] = useState<number | null>(null);
  const visible = ticks.slice(-SLOTS);
  const offset = SLOTS - visible.length;

  const scaleMax = useMemo(() => {
    const ms = visible.filter((t) => t.status === "up" && t.ms !== null).map((t) => t.ms as number).sort((a, b) => a - b);
    if (!ms.length) return 200;
    const p95 = ms[Math.min(ms.length - 1, Math.floor(ms.length * 0.95))]!;
    return Math.max(200, p95 * 1.1);
  }, [visible]);

  const up = visible.filter((t) => t.status === "up").length;
  const down = visible.length - up;
  const label = visible.length
    ? `Last ${visible.length} checks: ${up} up, ${down} down. Use arrow keys to inspect each check.`
    : "No checks yet.";

  const slotFromPointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.min(SLOTS - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * SLOTS)));
  };
  const activeTick = active !== null ? visible[active - offset] : undefined;

  const onKey = (e: React.KeyboardEvent) => {
    if (!visible.length) return;
    const cur = active ?? SLOTS - 1;
    const next = { ArrowLeft: cur - 1, ArrowRight: cur + 1, Home: offset, End: SLOTS - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setActive(Math.min(SLOTS - 1, Math.max(offset, next)));
  };

  return (
    <div
      role="group"
      tabIndex={0}
      aria-label={label}
      className={`relative ${className}`}
      onPointerMove={(e) => setActive(slotFromPointer(e))}
      onPointerLeave={() => setActive(null)}
      onFocus={() => setActive((a) => a ?? SLOTS - 1)}
      onBlur={() => setActive(null)}
      onKeyDown={onKey}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-7 w-full" aria-hidden>
        {Array.from({ length: SLOTS }, (_, i) => {
          const t = visible[i - offset];
          const x = i * SLOT_W;
          if (!t) return <rect key={i} x={x} y={H - 2} width={BAR_W} height={2} rx={0.5} fill="var(--line-strong)" opacity={0.6} />;
          const failed = t.status === "down";
          const h = failed ? H : 6 + (H - 6) * Math.min(1, (t.ms ?? 0) / scaleMax);
          return (
            <rect
              key={i}
              x={x}
              y={H - h}
              width={BAR_W}
              height={h}
              rx={0.75}
              fill={failed ? "var(--bad)" : "var(--good)"}
              opacity={active !== null && active !== i ? 0.55 : 1}
            />
          );
        })}
      </svg>
      {activeTick && active !== null && (
        <div
          role="status"
          className="pointer-events-none absolute bottom-full z-20 mb-1 w-max max-w-[16rem] rounded-[var(--radius-control)] border border-[var(--line-strong)] bg-[var(--overlay)] px-2.5 py-1.5 text-xs shadow-[var(--shadow-overlay)]"
          style={{ left: `${((active + 0.5) / SLOTS) * 100}%`, transform: `translateX(-${((active + 0.5) / SLOTS) * 100}%)` }}
        >
          <div className="num font-semibold">
            {activeTick.status === "up" ? formatMs(activeTick.ms) : "Failed check"}
          </div>
          <div className="num text-[var(--ink-2)]">{formatTime(activeTick.at)}</div>
        </div>
      )}
    </div>
  );
}
