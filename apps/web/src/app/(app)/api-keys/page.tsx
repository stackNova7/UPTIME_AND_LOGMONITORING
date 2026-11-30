"use client";

import { useState, useSyncExternalStore } from "react";
import { Check, Copy, KeyRound, Loader2, Trash2 } from "lucide-react";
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
import { formatDateTime, relativeTime } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import { useForm } from "@/lib/use-form";
import type { ApiKey, CreatedApiKey } from "@/lib/types";

const noSubscribe = () => () => {};

export default function ApiKeysPage() {
  const keys = useApi<ApiKey[]>("/api/api-keys");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [created, setCreated] = useState<CreatedApiKey>();
  const [copied, setCopied] = useState(false);
  const form = useForm({ name: "" }, { name: (v) => (v.trim() ? undefined : "Enter a name, like Production API.") });

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setProblem(undefined);
    if (form.validateAll()) {
      document.getElementById("f-name")?.focus();
      return;
    }
    setBusy(true);
    try {
      setCreated(await api<CreatedApiKey>("/api/api-keys", { method: "POST", json: { name: form.values.name.trim() } }));
      setCopied(false);
      form.setValue("name", "");
      keys.refresh();
    } catch (err) {
      setProblem(describeError(err, "create this key"));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setProblem(undefined);
    try {
      await api(`/api/api-keys/${id}`, { method: "DELETE" });
      if (created?.id === id) setCreated(undefined);
      keys.refresh();
    } catch (err) {
      setProblem(describeError(err, "revoke this key"));
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setProblem("We couldn't copy automatically. Select the key and copy it by hand.");
    }
  }

  // The server has no origin to show, so it renders a placeholder; reading `window` during render
  // would make the hydrated HTML differ from the server's. This swaps in the real origin after hydration.
  const origin = useSyncExternalStore(noSubscribe, () => window.location.origin, () => "https://your-host");
  const sampleKey = created?.key ?? "YOUR_API_KEY";

  return (
    <>
      <h1 className="text-2xl">API keys</h1>
      <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
        Keys let your services send logs. A key only writes logs for this organization and can't read anything.
      </p>

      {problem && <p role="alert" className="mt-4 rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">{problem}</p>}

      {created && (
        <section className="panel mt-6 border-[var(--brand)] p-6" aria-labelledby="new-key-title">
          <h2 id="new-key-title" className="text-base">Copy your new key now</h2>
          <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">
            This is the only time it is shown. We keep a one-way hash, so a lost key can't be recovered. Revoke it and create another.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <code className="num min-w-0 flex-1 rounded-[var(--radius-control)] bg-[var(--wash)] px-3 py-2.5 text-sm break-all select-all">{created.key}</code>
            <Button variant="outline" onClick={() => copy(created.key)}>
              {copied ? <><Check aria-hidden /> Copied</> : <><Copy aria-hidden /> Copy key</>}
            </Button>
          </div>
        </section>
      )}

      <section className="panel mt-6 overflow-hidden" aria-labelledby="keys-title">
        <h2 id="keys-title" className="px-4 pt-4 pb-2 text-base">Your keys</h2>
        {keys.error && !keys.data ? (
          <div className="p-4"><ErrorPanel error={keys.error} doing="load your keys" onRetry={keys.refresh} /></div>
        ) : !keys.data ? (
          <div className="skeleton m-4 h-14" aria-hidden />
        ) : keys.data.length === 0 ? (
          <EmptyState title="No keys yet" body="Create one below, then use it to send logs from a service." />
        ) : (
          <ul>
            {keys.data.map((k) => (
              <li key={k.id} className="flex items-center gap-3 border-t border-[var(--line)] px-4 py-3">
                <KeyRound aria-hidden className="size-4 shrink-0 text-[var(--ink-2)]" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-base font-medium">{k.name}</div>
                  <div className="num truncate text-sm text-[var(--ink-2)]">
                    {k.prefix}… · created {formatDateTime(k.createdAt)} · {k.lastUsedAt ? `last used ${relativeTime(k.lastUsedAt)}` : "never used"}
                  </div>
                </div>
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <IconButton label={`Revoke key ${k.name}`}><Trash2 aria-hidden /></IconButton>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogTitle>Revoke {k.name}?</AlertDialogTitle>
                    <AlertDialogDescription>Services using this key will start getting rejected right away. Logs already stored are kept.</AlertDialogDescription>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep key</AlertDialogCancel>
                      <AlertDialogAction variant="destructive" onClick={() => revoke(k.id)}>Revoke {k.name}</AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel mt-4 p-6" aria-labelledby="add-title">
        <h2 id="add-title" className="text-base">Create a key</h2>
        <form onSubmit={create} noValidate className="mt-4 max-w-xl space-y-5">
          <FormField id="f-name" label="Name" hint="Something that tells you which service uses it." error={form.error("name")}>
            <Input id="f-name" autoComplete="off" value={form.values.name} aria-invalid={!!form.error("name")} aria-describedby="f-name-msg"
              onChange={(e) => form.setValue("name", e.target.value)} onBlur={() => form.onBlur("name")} onFocus={() => form.onFocus("name")} />
          </FormField>
          <Button type="submit" aria-busy={busy}>
            {busy && <Loader2 aria-hidden className="animate-spin" />}
            {busy ? "Creating key…" : "Create key"}
          </Button>
        </form>
      </section>

      <section className="panel mt-4 p-6" aria-labelledby="send-title">
        <h2 id="send-title" className="text-base">Send a log</h2>
        <p className="mt-1 max-w-[65ch] text-sm text-[var(--ink-2)]">Up to 500 entries per request. Level is one of debug, info, warn, error or fatal.</p>
        <pre className="num mt-3 overflow-x-auto rounded-[var(--radius-control)] bg-[var(--wash)] p-4 text-sm leading-relaxed">{`curl -X POST ${origin}/api/logs \\
  -H "authorization: Bearer ${sampleKey}" \\
  -H "content-type: application/json" \\
  -d '{"service":"web","logs":[{"level":"error","message":"payment failed","attrs":{"order":4411}}]}'`}</pre>
      </section>
    </>
  );
}
