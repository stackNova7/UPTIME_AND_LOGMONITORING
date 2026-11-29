"use client";

type Listener = () => void;

const listeners = new Set<Listener>();
let source: EventSource | null = null;

function connect() {
  if (source || typeof EventSource === "undefined") return;
  source = new EventSource("/api/stream");
  // Any result means some number on screen is stale. Callers refetch rather than patch state,
  // so the screen always matches what the API would return.
  source.onmessage = () => listeners.forEach((fn) => fn());
}

/** Shares one EventSource across every subscriber on the page. Returns an unsubscribe function. */
export function subscribeLive(fn: Listener): () => void {
  listeners.add(fn);
  connect();
  return () => {
    listeners.delete(fn);
    if (!listeners.size && source) {
      source.close();
      source = null;
    }
  };
}
