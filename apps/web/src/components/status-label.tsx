import { CircleCheck, CircleDashed, CircleOff, CircleX } from "lucide-react";
import type { MonitorView } from "@/lib/types";

const COPY: Record<MonitorView, { word: string; Icon: typeof CircleCheck; color: string }> = {
  up: { word: "Up", Icon: CircleCheck, color: "var(--good-text)" },
  down: { word: "Down", Icon: CircleX, color: "var(--bad-text)" },
  paused: { word: "Paused", Icon: CircleOff, color: "var(--ink-2)" },
  waiting: { word: "Waiting for first check", Icon: CircleDashed, color: "var(--ink-2)" },
};

/** State is always an icon plus a word; colour only reinforces it. */
export function StatusLabel({ view, className = "" }: { view: MonitorView; className?: string }) {
  const { word, Icon, color } = COPY[view];
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm font-medium ${className}`} style={{ color }}>
      <Icon aria-hidden className="size-4 shrink-0" />
      {word}
    </span>
  );
}
