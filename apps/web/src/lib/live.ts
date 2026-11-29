"use client";

/** `check`: a monitor has a new result. `logs`: new log entries were stored (at most one event a second). */
export type LiveEventType = "check" | "logs";
type Listener = () => void;

const listeners = new Map<LiveEventType, Set<Listener>>();
let source: EventSource | null = null;

function connect() {
  if (source || typeof EventSource === "undefined") return;
  source = new EventSource("/api/stream");
  // An event means some number on screen is stale. Callers refetch rather than patch state,
  // so the screen always matches what the API would return.
  source.onmessage = (e: MessageEvent<string>) => {
    let type: LiveEventType = "check";
    try {
      const t = (JSON.parse(e.data) as { type?: string }).type;
      if (t === "logs") type = "logs";
    } catch {
      // Not JSON: treat it as a check result, which is what the stream carried first.
    }
    listeners.get(type)?.forEach((fn) => fn());
  };
}

const total = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);

/**
 * Shares one EventSource across every subscriber on the page, and calls `fn` only for events of
 * `type`, so a busy log sender does not make monitor views refetch. Returns an unsubscribe function.
 */
export function subscribeLive(fn: Listener, type: LiveEventType = "check"): () => void {
  let set = listeners.get(type);
  if (!set) listeners.set(type, (set = new Set()));
  set.add(fn);
  connect();
  return () => {
    set.delete(fn);
    if (!total() && source) {
      source.close();
      source = null;
    }
  };
}
