"use client";

import { use } from "react";
import { MonitorForm } from "@/components/monitor-form";
import { ErrorPanel, RowSkeleton } from "@/components/states";
import { useApi } from "@/lib/use-api";
import { useDocumentTitle } from "@/lib/use-document-title";
import type { Monitor } from "@/lib/types";

export default function EditMonitorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data, error, loading, refresh } = useApi<Monitor>(`/api/monitors/${id}`);
  useDocumentTitle(data ? `Edit ${data.name}` : undefined);
  if (error) return <ErrorPanel error={error} doing="load this monitor" onRetry={refresh} />;
  if (loading || !data) return <RowSkeleton rows={4} />;
  return <MonitorForm monitor={data} />;
}
