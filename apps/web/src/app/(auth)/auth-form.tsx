"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FormField } from "@/components/form-field";
import { ApiError, api } from "@/lib/api";
import { useForm } from "@/lib/use-form";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const router = useRouter();
  const signup = mode === "signup";
  const form = useForm(
    { name: "", email: "", password: "" },
    {
      name: (v) => (signup && !v.trim() ? "Enter your name." : undefined),
      email: (v) => (EMAIL.test(v) ? undefined : "Enter an email like name@domain.com."),
      password: (v) => (v.length >= 8 ? undefined : signup ? "Use at least 8 characters." : "Enter your password."),
    },
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setProblem(undefined);
    const first = form.validateAll();
    if (first && !(first === "name" && !signup)) {
      document.getElementById(`f-${String(first)}`)?.focus();
      return;
    }
    setBusy(true);
    try {
      await api(signup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", {
        method: "POST",
        json: signup ? form.values : { email: form.values.email, password: form.values.password },
      });
      router.replace("/monitors");
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.status === 0) setProblem("We couldn't reach the server. Check your connection and try again.");
      else if (err instanceof ApiError && err.status >= 500) setProblem("Something went wrong on our side. Try again in a moment.");
      else if (signup && err instanceof ApiError && err.status === 403) setProblem("This server isn't taking new sign-ups. Ask its owner for an account, or sign in if you have one.");
      else if (signup) setProblem("We couldn't create that account. If you already have one, sign in instead.");
      else setProblem("We couldn't sign you in with that email and password. Check both and try again.");
    }
  }

  return (
    <div>
      <p className="mb-6 text-base font-semibold tracking-[-0.01em]">Uptime</p>
      <div className="panel p-6">
        <h1 className="text-2xl">{signup ? "Create your account" : "Sign in"}</h1>
        <p className="mt-1 text-sm text-[var(--ink-2)]">
          {signup ? "You'll get an organization to put your monitors in." : "Pick up where your monitors left off."}
        </p>

        <form onSubmit={submit} noValidate className="mt-6 space-y-4">
          {problem && (
            <p role="alert" className="rounded-[var(--radius-control)] border border-[var(--bad)] px-3 py-2 text-sm text-[var(--bad-text)]">
              {problem}
            </p>
          )}
          {signup && (
            <FormField id="f-name" label="Full name" error={form.error("name")}>
              <Input
                id="f-name"
                autoComplete="name"
                value={form.values.name}
                aria-invalid={!!form.error("name")}
                aria-describedby="f-name-msg"
                onChange={(e) => form.setValue("name", e.target.value)}
                onBlur={() => form.onBlur("name")}
                onFocus={() => form.onFocus("name")}
              />
            </FormField>
          )}
          <FormField id="f-email" label="Email" error={form.error("email")}>
            <Input
              id="f-email"
              type="email"
              autoComplete="email"
              value={form.values.email}
              aria-invalid={!!form.error("email")}
              aria-describedby="f-email-msg"
              onChange={(e) => form.setValue("email", e.target.value)}
              onBlur={() => form.onBlur("email")}
              onFocus={() => form.onFocus("email")}
            />
          </FormField>
          <FormField id="f-password" label="Password" hint={signup ? "At least 8 characters." : undefined} error={form.error("password")}>
            <Input
              id="f-password"
              type="password"
              autoComplete={signup ? "new-password" : "current-password"}
              value={form.values.password}
              aria-invalid={!!form.error("password")}
              aria-describedby="f-password-msg"
              onChange={(e) => form.setValue("password", e.target.value)}
              onBlur={() => form.onBlur("password")}
              onFocus={() => form.onFocus("password")}
            />
          </FormField>
          <Button type="submit" className="w-full" aria-busy={busy}>
            {busy && <Loader2 aria-hidden className="animate-spin" />}
            {busy ? (signup ? "Creating account…" : "Signing in…") : signup ? "Create account" : "Sign in"}
          </Button>
        </form>
      </div>
      <p className="mt-4 text-sm text-[var(--ink-2)]">
        {signup ? "Already have an account? " : "New here? "}
        <Link href={signup ? "/login" : "/signup"} className="font-medium text-[var(--brand)] underline underline-offset-4">
          {signup ? "Sign in" : "Create an account"}
        </Link>
      </p>
    </div>
  );
}
