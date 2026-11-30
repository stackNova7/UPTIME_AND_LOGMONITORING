"use client";

import { useState } from "react";
import { Loader2, Mail, Trash2, Webhook } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/icon-button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { FormField } from "@/components/form-field";
import { EmptyState, ErrorPanel } from "@/components/states";
import { api, describeError } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { useForm } from "@/lib/use-form";
import type { Channel } from "@/lib/types";
import { cn } from "@/lib/utils";

type Kind = Channel["type"];
const KINDS: { id: Kind; label: string; field: string; hint: string }[] = [
  { id: "email", label: "Email", field: "Email address", hint: "Alerts are sent from the server's configured sender." },
  { id: "slack", label: "Slack", field: "Incoming webhook URL", hint: "Create one in Slack under Incoming Webhooks. It starts with https://hooks.slack.com." },
  { id: "webhook", label: "Webhook", field: "Webhook URL", hint: "We send a JSON POST for every alert. The address must start with https://." },
];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ChannelsPage() {
  const channels = useApi<Channel[]>("/api/channels");
  const [kind, setKind] = useState<Kind>("email");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const spec = KINDS.find((k) => k.id === kind)!;

  const form = useForm(
    { name: "", destination: "" },
    {
      name: (v) => (v.trim() ? undefined : "Enter a name, like On-call email."),
      destination: (v) => {
        if (kind === "email") return EMAIL.test(v) ? undefined : "Enter an email like name@domain.com.";
        try {
          return new URL(v).protocol === "https:" ? undefined : "Start the address with https://.";
        } catch {
          return "Enter an address like https://hooks.example.com/alerts.";
        }
      },
    },
  );

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setProblem(undefined);
    const first = form.validateAll();
    if (first) {
      document.getElementById(`f-${String(first)}`)?.focus();
      return;
    }
    setBusy(true);
    try {
      await api("/api/channels", {
        method: "POST",
        json: { type: kind, name: form.values.name.trim(), config: kind === "email" ? { to: form.values.destination.trim() } : { url: form.values.destination.trim() } },
      });
      form.setValue("name", "");
      form.setValue("destination", "");
      channels.refresh();
    } catch (err) {
      setProblem(describeError(err, "add this channel"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setProblem(undefined);
    try {
      await api(`/api/channels/${id}`, { method: "DELETE" });
      channels.refresh();
    } catch (err) {
      setProblem(describeError(err, "delete this channel"));
    }
  }

  return (
    <>
      <h1 className="text-2xl">Channels</h1>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
        Where alerts go. Every channel hears when a monitor goes down, when it's still down, and when it recovers.
      </p>

      {problem && (
        <p role="alert" className="mt-4 rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">{problem}</p>
      )}

      <section className="panel mt-6 overflow-hidden" aria-labelledby="ch-title">
        <h2 id="ch-title" className="px-4 pt-4 pb-2 text-base">Your channels</h2>
        {channels.error && !channels.data ? (
          <div className="p-4"><ErrorPanel error={channels.error} doing="load your channels" onRetry={channels.refresh} /></div>
        ) : !channels.data ? (
          <div className="skeleton m-4 h-14" aria-hidden />
        ) : channels.data.length === 0 ? (
          <EmptyState title="No channels yet" body="Add one below so you hear about outages without watching the dashboard." />
        ) : (
          <ul>
            {channels.data.map((c) => (
              <li key={c.id} className="flex items-center gap-3 border-t border-[var(--line)] px-4 py-3">
                {c.type === "email" ? <Mail aria-hidden className="size-4 shrink-0 text-[var(--ink-2)]" /> : <Webhook aria-hidden className="size-4 shrink-0 text-[var(--ink-2)]" />}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-medium">{c.name}</div>
                  <div className="truncate text-sm text-[var(--ink-2)]">
                    {KINDS.find((k) => k.id === c.type)?.label}: {c.config.to ?? c.config.url?.replace(/^https:\/\//, "")}
                  </div>
                </div>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <IconButton label={`Delete channel ${c.name}`}><Trash2 aria-hidden /></IconButton>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogTitle>Delete {c.name}?</AlertDialogTitle>
                    <AlertDialogDescription>Alerts will stop going here. Any alerts still waiting to be sent to it are dropped.</AlertDialogDescription>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep channel</AlertDialogCancel>
                      <AlertDialogAction variant="destructive" onClick={() => remove(c.id)}>Delete {c.name}</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel mt-4 p-6" aria-labelledby="add-title">
        <h2 id="add-title" className="text-base">Add a channel</h2>
        <form onSubmit={add} noValidate className="mt-4 max-w-xl space-y-5">
          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">Type</legend>
            <div className="inline-flex rounded-[var(--radius-control)] border border-[var(--line-strong)] p-0.5">
              {KINDS.map((k) => (
                <button
                  key={k.id}
                  type="button"
                  aria-pressed={kind === k.id}
                  onClick={() => { setKind(k.id); form.setValue("destination", ""); }}
                  className={cn("min-h-11 rounded-[4px] px-3 text-sm font-medium md:min-h-8", kind === k.id ? "bg-[var(--ink)] text-[var(--canvas)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)]")}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </fieldset>
          <FormField id="f-name" label="Name" error={form.error("name")}>
            <Input id="f-name" autoComplete="off" value={form.values.name} aria-invalid={!!form.error("name")} aria-describedby="f-name-msg"
              onChange={(e) => form.setValue("name", e.target.value)} onBlur={() => form.onBlur("name")} onFocus={() => form.onFocus("name")} />
          </FormField>
          <FormField id="f-destination" label={spec.field} hint={spec.hint} error={form.error("destination")}>
            <Input id="f-destination" type={kind === "email" ? "email" : "url"} autoComplete="off" spellCheck={false} value={form.values.destination}
              aria-invalid={!!form.error("destination")} aria-describedby="f-destination-msg"
              onChange={(e) => form.setValue("destination", e.target.value)} onBlur={() => form.onBlur("destination")} onFocus={() => form.onFocus("destination")} />
          </FormField>
          <Button type="submit" aria-busy={busy}>
            {busy && <Loader2 aria-hidden className="animate-spin" />}
            {busy ? "Adding channel…" : "Add channel"}
          </Button>
        </form>
      </section>
    </>
  );
}
