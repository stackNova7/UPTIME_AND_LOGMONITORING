"use client";

import { useSyncExternalStore } from "react";

const noSubscribe = () => () => {};
const fmt = (iso: string, timeZone?: string) =>
  new Date(iso).toLocaleString("en", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone });

/**
 * A date and time in the viewer's own time zone. Server-rendered pages would otherwise show the
 * server's zone (UTC in Docker) with nothing to say so. The server and the first client render
 * agree on UTC, labelled as such; the browser then switches to local time.
 */
export function LocalTime({ iso }: { iso: string }) {
  const local = useSyncExternalStore(noSubscribe, () => true, () => false);
  return <time dateTime={iso}>{local ? fmt(iso) : `${fmt(iso, "UTC")} UTC`}</time>;
}
