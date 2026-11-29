"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, describeError } from "./api";
import { subscribeLive } from "./live";
import type { LogEntry, LogsPage, LogTail } from "./types";

/** Entries kept on screen; past this the oldest are let go and come back through "Load older". */
const MAX_ENTRIES = 1000;
const POLL_MS = 15_000;

/** Newest first: by timestamp, then by ingest order for entries that share one. */
function compare(a: LogEntry, b: LogEntry): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? 1 : -1;
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x === y ? 0 : x < y ? 1 : -1;
}

const cursorOf = (e: LogEntry) => `${e.ts}~${e.id}`;

export interface LogFeed {
  entries: LogEntry[];
  /** True until the first page for the current filters arrives. */
  loading: boolean;
  error: unknown;
  retry: () => void;
  hasOlder: boolean;
  loadOlder: () => Promise<void>;
  olderBusy: boolean;
  olderError: string | undefined;
}

/**
 * The log list: the newest page for the filters, older pages on request, and while `live` is on,
 * new entries merged in as they arrive. New entries are found by ingest order (the server's
 * tail cursor), not by timestamp, so an entry sent late with an old timestamp still shows up in
 * its place. Live updates come from the stream's `logs` events, with polling as the fallback.
 */
export function useLogFeed({ listQs, tailQs, live }: { listQs: string; tailQs: string; live: boolean }): LogFeed {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState<string>();
  const gen = useRef(0);
  const tailAfter = useRef<string | undefined>(undefined);
  const tailBusy = useRef(false);
  const state = useRef({ entries, nextBefore });
  state.current = { entries, nextBefore };

  const fail = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      window.location.assign("/login");
      return true;
    }
    return false;
  }, []);

  const loadFirst = useCallback(async () => {
    const mine = ++gen.current;
    tailAfter.current = undefined;
    try {
      const page = await api<LogsPage>(`/api/logs?${listQs}`);
      if (mine !== gen.current) return;
      setEntries(page.entries);
      setNextBefore(page.nextBefore);
      setError(undefined);
      setOlderError(undefined);
      tailAfter.current = page.tailAfter;
    } catch (err) {
      if (mine !== gen.current || fail(err)) return;
      setError(err);
    } finally {
      if (mine === gen.current) setLoading(false);
    }
  }, [listQs, fail]);

  /** Merges new entries in order, keeps the list bounded, and never shows what lies past an unloaded page. */
  const merge = useCallback((incoming: LogEntry[]) => {
    if (!incoming.length) return;
    const { entries: cur, nextBefore: older } = state.current;
    const bottom = cur[cur.length - 1];
    const seen = new Set(cur.map((e) => e.id));
    // With older pages still unloaded, anything below the current bottom belongs to them; "Load older" brings it.
    const fresh = incoming.filter((e) => !seen.has(e.id) && !(older && bottom && compare(e, bottom) > 0));
    if (!fresh.length) return;
    let next = [...cur, ...fresh].sort(compare);
    let cursor = older;
    if (next.length > MAX_ENTRIES) {
      next = next.slice(0, MAX_ENTRIES);
      cursor = cursorOf(next[next.length - 1]!);
    }
    setEntries(next);
    setNextBefore(cursor);
  }, []);

  const tail = useCallback(async () => {
    if (!tailAfter.current || tailBusy.current) return;
    const mine = gen.current;
    tailBusy.current = true;
    try {
      const res = await api<LogTail>(`/api/logs/tail?${tailQs}&after=${tailAfter.current}`);
      if (mine !== gen.current) return;
      tailAfter.current = res.after;
      // A flood since the last look: start over from the newest page rather than walk the backlog.
      if (res.more) void loadFirst();
      else merge(res.entries);
    } catch (err) {
      fail(err); // otherwise the next event or poll tries again
    } finally {
      tailBusy.current = false;
    }
  }, [tailQs, merge, loadFirst, fail]);

  useEffect(() => {
    setLoading(state.current.entries.length === 0);
    void loadFirst();
    return () => {
      gen.current++;
    };
  }, [loadFirst]);

  useEffect(() => {
    if (!live) return;
    void tail(); // catch up on what arrived while paused
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeLive(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void tail();
      }, 500);
    }, "logs");
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void tail();
    }, POLL_MS);
    return () => {
      off();
      clearInterval(poll);
      if (timer) clearTimeout(timer);
    };
  }, [live, tail]);

  const loadOlder = useCallback(async () => {
    const before = state.current.nextBefore;
    if (!before) return;
    const mine = gen.current;
    setOlderBusy(true);
    setOlderError(undefined);
    try {
      const p = new URLSearchParams(listQs);
      p.set("before", before);
      const more = await api<LogsPage>(`/api/logs?${p}`);
      if (mine !== gen.current) return;
      const seen = new Set(state.current.entries.map((e) => e.id));
      setEntries((cur) => [...cur, ...more.entries.filter((e) => !seen.has(e.id))]);
      setNextBefore(more.nextBefore);
    } catch (err) {
      if (mine === gen.current && !fail(err)) setOlderError(describeError(err, "load older logs"));
    } finally {
      setOlderBusy(false);
    }
  }, [listQs, fail]);

  return {
    entries,
    loading,
    error,
    retry: () => void loadFirst(),
    hasOlder: nextBefore !== null,
    loadOlder,
    olderBusy,
    olderError,
  };
}
