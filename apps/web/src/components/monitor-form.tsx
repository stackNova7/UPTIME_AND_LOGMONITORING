"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronLeft, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { FormField } from "@/components/form-field";
import { ApiError, api } from "@/lib/api";
import { INTERVALS } from "@/lib/format";
import { useForm } from "@/lib/use-form";
import type { Monitor } from "@/lib/types";

const selectClass =
  "min-h-11 w-full rounded-[var(--radius-control)] border border-input bg-[var(--surface)] px-3 py-2 text-base text-foreground md:min-h-9 md:text-sm";

function urlProblem(v: string): string | undefined {
  const value = v.trim();
  if (!value) return "Enter the address to check, like https://example.com.";
  if (/^tcp:\/\//.test(value)) return /^tcp:\/\/[^/:\s]+:\d{1,5}$/.test(value) ? undefined : "A port check needs a host and port, like tcp://db.example.com:5432.";
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? undefined : "Start the address with https://, http:// or tcp://.";
  } catch {
    return "Enter an address like https://example.com.";
  }
}

const intIn = (min: number, max: number, what: string) => (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? undefined : `Enter ${what} between ${min} and ${max}.`;
};

/** Create form when `monitor` is absent, edit form when it is given. */
export function MonitorForm({ monitor }: { monitor?: Monitor }) {
  const router = useRouter();
  const editing = !!monitor;
  const form = useForm(
    {
      name: monitor?.name ?? "",
      url: monitor?.url ?? "",
      interval: String(monitor?.intervalSeconds ?? 60),
      timeoutSeconds: String((monitor?.timeoutMs ?? 10_000) / 1000),
      expectedStatus: String(monitor?.expectedStatus ?? 200),
      keyword: monitor?.keyword ?? "",
      failureThreshold: String(monitor?.failureThreshold ?? 3),
      recoveryThreshold: String(monitor?.recoveryThreshold ?? 2),
      isPublic: monitor?.isPublic ?? false,
    },
    {
      name: (v) => (v.trim() ? undefined : "Enter a name, like Marketing site."),
      url: urlProblem,
      timeoutSeconds: intIn(1, 60, "whole seconds"),
      expectedStatus: intIn(100, 599, "a status code"),
      failureThreshold: intIn(1, 20, "a number of checks"),
      recoveryThreshold: intIn(1, 20, "a number of checks"),
    },
    // A new monitor's fields survive a refresh or a wrong click; an edit starts from the saved monitor.
    { draftKey: editing ? undefined : "upm:draft:new-monitor" },
  );
  const isPublic = form.values.isPublic;
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const isTcp = form.values.url.trim().startsWith("tcp://");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setProblem(undefined);
    const first = form.validateAll();
    if (first) {
      if (["timeoutSeconds", "expectedStatus", "failureThreshold", "recoveryThreshold"].includes(String(first))) setAdvanced(true);
      requestAnimationFrame(() => document.getElementById(`f-${String(first)}`)?.focus());
      return;
    }
    const v = form.values;
    setBusy(true);
    try {
      const saved = await api<Monitor>(editing ? `/api/monitors/${monitor.id}` : "/api/monitors", {
        method: editing ? "PATCH" : "POST",
        json: {
          name: v.name.trim(),
          url: v.url.trim(),
          intervalSeconds: Number(v.interval),
          timeoutMs: Number(v.timeoutSeconds) * 1000,
          failureThreshold: Number(v.failureThreshold),
          recoveryThreshold: Number(v.recoveryThreshold),
          isPublic,
          ...(isTcp ? {} : { expectedStatus: Number(v.expectedStatus), keyword: v.keyword.trim() || null }),
        },
      });
      form.clearDraft();
      router.push(`/monitors/${saved.id}`);
    } catch (err) {
      setBusy(false);
      setProblem(
        err instanceof ApiError && err.status === 400
          ? "We couldn't save that monitor. Check the address and settings, then try again."
          : `We couldn't ${editing ? "save your changes" : "create the monitor"}. Check your connection and try again.`,
      );
    }
  }

  const bind = (name: Exclude<keyof typeof form.values, "isPublic">) => ({
    id: `f-${name}`,
    value: form.values[name] as string,
    "aria-invalid": !!form.error(name),
    "aria-describedby": `f-${name}-msg`,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => form.setValue(name, e.target.value),
    onBlur: () => form.onBlur(name),
    onFocus: () => form.onFocus(name),
  });

  return (
    <div className="max-w-xl">
      <Link href={editing ? `/monitors/${monitor.id}` : "/monitors"} className="inline-flex min-h-11 items-center gap-1 text-sm text-[var(--ink-2)] hover:text-[var(--ink)]">
        <ChevronLeft aria-hidden className="size-4" /> {editing ? monitor.name : "Monitors"}
      </Link>
      <h1 className="mt-1 text-2xl">{editing ? "Edit monitor" : "Add monitor"}</h1>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
        {editing ? "Changes apply from the next check." : "We check the address on a schedule and alert you when it stops answering."}
      </p>

      <form onSubmit={submit} noValidate className="panel mt-6 space-y-5 p-6">
        {form.draftRestored && (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--line-strong)] px-3 py-2 text-sm text-[var(--ink-2)]">
            Picked up where you left off. These details were kept in this browser.
            <Button type="button" variant="outline" size="sm" onClick={form.discardDraft}>Start over</Button>
          </div>
        )}
        {problem && (
          <p role="alert" className="rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">
            {problem}
          </p>
        )}
        <FormField id="f-name" label="Name" error={form.error("name")}>
          <Input {...bind("name")} autoComplete="off" />
        </FormField>
        <FormField id="f-url" label="Address" hint="A website like https://example.com, or a port like tcp://db.example.com:5432." error={form.error("url")}>
          <Input {...bind("url")} type="text" inputMode="url" autoComplete="off" spellCheck={false} />
        </FormField>
        <FormField id="f-interval" label="Check every">
          <select {...bind("interval")} className={selectClass}>
            {INTERVALS.map((i) => (
              <option key={i.value} value={i.value}>{i.label}</option>
            ))}
            {!INTERVALS.some((i) => String(i.value) === form.values.interval) && (
              <option value={form.values.interval}>Every {form.values.interval} seconds</option>
            )}
          </select>
        </FormField>

        <div className="flex min-h-11 items-center justify-between gap-4">
          <div>
            <Label htmlFor="f-public">Show on public status page</Label>
            <p className="text-sm text-[var(--ink-2)]">Shows the name and uptime, never the address.</p>
          </div>
          <Switch id="f-public" checked={isPublic} onCheckedChange={(on) => form.setValue("isPublic", on)} />
        </div>

        <div className="border-t border-[var(--line)] pt-3">
          <button
            type="button"
            aria-expanded={advanced}
            aria-controls="advanced"
            onClick={() => setAdvanced((a) => !a)}
            className="min-h-11 text-sm font-medium text-[var(--brand)] underline underline-offset-4"
          >
            {advanced ? "Hide advanced settings" : "Show advanced settings"}
          </button>
          <div id="advanced" hidden={!advanced} className="mt-3 space-y-5">
            <FormField id="f-timeoutSeconds" label="Give up after (seconds)" error={form.error("timeoutSeconds")}>
              <Input {...bind("timeoutSeconds")} inputMode="numeric" />
            </FormField>
            {!isTcp && (
              <>
                <FormField id="f-expectedStatus" label="Expected status code" error={form.error("expectedStatus")}>
                  <Input {...bind("expectedStatus")} inputMode="numeric" />
                </FormField>
                <FormField id="f-keyword" label="Page must contain" hint="Optional. The check fails if this text is missing from the response.">
                  <Input {...bind("keyword")} autoComplete="off" />
                </FormField>
              </>
            )}
            <FormField id="f-failureThreshold" label="Failed checks in a row before alerting" hint="A single failed check never opens an incident." error={form.error("failureThreshold")}>
              <Input {...bind("failureThreshold")} inputMode="numeric" />
            </FormField>
            <FormField id="f-recoveryThreshold" label="Passing checks in a row before recovery" error={form.error("recoveryThreshold")}>
              <Input {...bind("recoveryThreshold")} inputMode="numeric" />
            </FormField>
          </div>
        </div>

        <div className="flex flex-wrap gap-2 pt-1">
          <Button type="submit" aria-busy={busy}>
            {busy && <Loader2 aria-hidden className="animate-spin" />}
            {editing ? (busy ? "Saving changes…" : "Save changes") : busy ? "Creating monitor…" : "Create monitor"}
          </Button>
          <Link href={editing ? `/monitors/${monitor.id}` : "/monitors"} className="inline-flex min-h-11 items-center px-3 text-sm font-medium text-[var(--ink-2)] hover:text-[var(--ink)] md:min-h-9">
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
