"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * Keeps a server-rendered status page current: refetches it every minute while the tab is
 * visible (and on return to it), and says when that last happened. Visitors leave status pages
 * open during an outage, so a page frozen at load time would quietly mislead them.
 */
export function StatusRefresh({ everyMs = 60_000 }: { everyMs?: number }) {
  const router = useRouter();
  const [updated, setUpdated] = useState<Date | null>(null);

  useEffect(() => {
    setUpdated(new Date());
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      router.refresh();
      setUpdated(new Date());
    };
    const t = setInterval(refresh, everyMs);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [router, everyMs]);

  return (
    <p className="mt-2 text-sm text-[var(--ink-2)]" aria-live="off">
      {updated ? `Updated at ${updated.toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" })}. Refreshes every minute.` : " "}
    </p>
  );
}
