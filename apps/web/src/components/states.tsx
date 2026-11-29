"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { describeError, errorDetails } from "@/lib/api";

/** Recoverable failure inside a page region: what happened, a retry, and details for support. */
export function ErrorPanel({ error, doing, onRetry }: { error: unknown; doing: string; onRetry: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div role="alert" className="panel p-6">
      <h2 className="text-base">Something went wrong</h2>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">{describeError(error, doing)}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button onClick={onRetry}>Try again</Button>
        <Button
          variant="outline"
          onClick={async () => {
            await navigator.clipboard?.writeText(errorDetails(error));
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }}
        >
          {copied ? "Copied" : "Copy error details"}
        </Button>
      </div>
    </div>
  );
}

export function EmptyState({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <section className="px-6 py-14 text-center" aria-labelledby="empty-title">
      <h2 id="empty-title" className="text-base">{title}</h2>
      <p className="mx-auto mt-1 max-w-[52ch] text-sm text-[var(--ink-2)]">{body}</p>
      {children && <div className="mt-5 flex flex-wrap justify-center gap-2">{children}</div>}
    </section>
  );
}

/** Skeleton rows shaped like the list they stand in for. Shown only after a short delay. */
export function RowSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div aria-hidden>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-4 border-t border-[var(--line)] px-4 py-4 first:border-t-0">
          <div className="skeleton h-4 w-16" />
          <div className="flex-1 space-y-2">
            <div className="skeleton h-4 w-40" />
            <div className="skeleton h-3 w-56" />
          </div>
          <div className="skeleton hidden h-7 w-48 md:block" />
        </div>
      ))}
    </div>
  );
}
