"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";
import { subscribeLive } from "./live";

export interface UseApi<T> {
  data: T | undefined;
  error: unknown;
  /** True until the first response for the current path arrives. */
  loading: boolean;
  /** True while a refetch is in flight; data from the previous response stays in place. */
  refreshing: boolean;
  refresh: () => void;
}

/**
 * GET with optional polling and live refresh (refetch, at most once a second, when the server
 * streams a new check result; polling stays on as the fallback if the stream drops). Keeps the previous data while refetching so charts and tables hold
 * their frame. A 401 sends the visitor to the login page.
 */
export function useApi<T>(path: string | null, opts: { interval?: number; live?: boolean } = {}): UseApi<T> {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(path !== null);
  const [refreshing, setRefreshing] = useState(false);
  const seq = useRef(0);
  const dataPath = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (path === null) return;
    const mine = ++seq.current;
    setRefreshing(true);
    try {
      const res = await api<T>(path);
      if (mine !== seq.current) return;
      setData(res);
      setError(undefined);
      dataPath.current = path;
    } catch (err) {
      if (mine !== seq.current) return;
      if (err instanceof ApiError && err.status === 401) {
        window.location.assign("/login");
        return;
      }
      setError(err);
    } finally {
      if (mine === seq.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [path]);

  useEffect(() => {
    if (path === null) return;
    if (dataPath.current !== path) setLoading(data === undefined);
    void load();
    if (!opts.interval) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, opts.interval);
    return () => {
      clearInterval(t);
      seq.current++;
    };
  }, [path, opts.interval, load]);

  useEffect(() => {
    if (path === null || !opts.live) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeLive(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 1000);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [path, opts.live, load]);

  return { data, error, loading, refreshing, refresh: () => void load() };
}
