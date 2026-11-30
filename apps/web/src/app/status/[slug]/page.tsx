import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CircleCheck, CircleX, TriangleAlert } from "lucide-react";
import { PulseTape } from "@/components/pulse-tape";
import { StatusLabel } from "@/components/status-label";
import { LocalTime } from "@/components/local-time";
import { StatusRefresh } from "@/components/status-refresh";
import { formatDuration, formatPct } from "@/lib/format";
import type { Tick } from "@/lib/types";

const API_URL = process.env.API_URL ?? "http://localhost:3000";

interface PublicStatus {
  organization: { name: string; slug: string };
  overall: "operational" | "partial" | "outage";
  monitors: { id: string; name: string; state: "up" | "down"; uptime30d: number | null; ticks: Tick[] }[];
  incidents: { id: string; monitor: string; startedAt: string; resolvedAt: string | null }[];
}

async function load(slug: string): Promise<PublicStatus | null> {
  const res = await fetch(`${API_URL}/api/public/status/${encodeURIComponent(slug)}`, { next: { revalidate: 30 } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`status page failed to load (${res.status})`);
  return res.json();
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const data = await load(slug).catch(() => null);
  return { title: data ? `${data.organization.name} status` : "Status" };
}

const OVERALL = {
  operational: { text: "All systems are operational", Icon: CircleCheck, color: "var(--good-text)" },
  partial: { text: "Some systems are down", Icon: TriangleAlert, color: "var(--bad-text)" },
  outage: { text: "Everything is down", Icon: CircleX, color: "var(--bad-text)" },
} as const;

export default async function StatusPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const data = await load(slug);
  if (!data) notFound();
  const overall = OVERALL[data.overall];
  const Icon = overall.Icon;

  return (
    <main className="mx-auto w-full max-w-[760px] px-4 py-10 md:px-8 md:py-16">
      <p className="text-sm text-[var(--ink-2)]">{data.organization.name}</p>
      <h1 className="mt-1 flex items-center gap-3 text-[2rem] tracking-[-0.02em]" style={{ color: overall.color }}>
        <Icon aria-hidden className="size-7 shrink-0" />
        {data.monitors.length === 0 ? "No services are listed yet" : overall.text}
      </h1>
      <StatusRefresh />

      <section className="panel mt-8 overflow-hidden" aria-label="Services">
        {data.monitors.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-[var(--ink-2)]">This page will list services once the team publishes them.</p>
        ) : (
          <ul>
            {data.monitors.map((m) => (
              <li key={m.id} className="border-t border-[var(--line)] px-4 py-4 first:border-t-0">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-base">{m.name}</h2>
                  <StatusLabel view={m.state} />
                </div>
                <PulseTape ticks={m.ticks} className="mt-3" />
                <div className="num mt-2 flex justify-between text-xs text-[var(--ink-2)]">
                  <span>Last 60 checks</span>
                  <span>{formatPct(m.uptime30d)} uptime over 30 days</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-10" aria-labelledby="past">
        <h2 id="past" className="text-base">Incidents in the last 30 days</h2>
        {data.incidents.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--ink-2)]">No incidents.</p>
        ) : (
          <ul className="mt-2">
            {data.incidents.map((i) => (
              <li key={i.id} className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-[var(--line)] py-3 text-sm">
                <span className="font-medium">{i.monitor}</span>
                <span className="num text-[var(--ink-2)]">
                  <LocalTime iso={i.startedAt} />, {i.resolvedAt ? `resolved after ${formatDuration(new Date(i.resolvedAt).getTime() - new Date(i.startedAt).getTime())}` : "ongoing"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
