"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Activity, BellRing, ExternalLink, KeyRound, Menu, ScrollText, TriangleAlert, X } from "lucide-react";
import { api } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/icon-button";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

interface Me {
  user: { name: string; email: string };
  organization: { name: string; slug: string } | null;
}

const NAV = [
  { href: "/monitors", label: "Monitors", Icon: Activity },
  { href: "/incidents", label: "Incidents", Icon: TriangleAlert },
  { href: "/logs", label: "Logs", Icon: ScrollText },
  { href: "/channels", label: "Channels", Icon: BellRing },
  { href: "/api-keys", label: "API keys", Icon: KeyRound },
] as const;

function Nav({ me, onNavigate }: { me: Me | undefined; onNavigate?: () => void }) {
  const pathname = usePathname();
  const router = useRouter();

  async function signOut() {
    try {
      await api("/api/auth/sign-out", { method: "POST", json: {} });
    } finally {
      router.push("/login");
    }
  }

  return (
    <div className="flex h-full flex-col">
      <div className="px-4 pt-5 pb-4">
        <Link href="/monitors" onClick={onNavigate} className="flex min-h-11 items-center text-base font-semibold tracking-[-0.01em]">
          Uptime
        </Link>
        <div className="truncate text-sm text-[var(--ink-2)]">{me?.organization?.name ?? " "}</div>
      </div>
      <nav aria-label="Main" className="flex flex-col gap-1 px-2">
        {NAV.map(({ href, label, Icon }) => {
          const current = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <Link
              key={href}
              href={href}
              onClick={onNavigate}
              aria-current={current ? "page" : undefined}
              className={cn(
                "flex min-h-11 items-center gap-3 rounded-[var(--radius-control)] px-3 text-sm font-medium",
                current ? "bg-[var(--wash)] text-[var(--ink)] shadow-[inset_2px_0_0_var(--brand)]" : "text-[var(--ink-2)] hover:bg-[var(--wash)] hover:text-[var(--ink)]",
              )}
            >
              <Icon aria-hidden className="size-4" />
              {label}
            </Link>
          );
        })}
        {me?.organization && (
          <a
            href={`/status/${me.organization.slug}`}
            target="_blank"
            rel="noreferrer"
            className="flex min-h-11 items-center gap-3 rounded-[var(--radius-control)] px-3 text-sm font-medium text-[var(--ink-2)] hover:bg-[var(--wash)] hover:text-[var(--ink)]"
          >
            <ExternalLink aria-hidden className="size-4" />
            Public status page
          </a>
        )}
      </nav>
      <div className="mt-auto border-t border-[var(--line)] p-4">
        <div className="truncate text-sm font-medium">{me?.user.name}</div>
        <div className="truncate text-xs text-[var(--ink-2)]">{me?.user.email}</div>
        <Button variant="outline" size="sm" className="mt-3 w-full" onClick={signOut}>
          Sign out
        </Button>
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { data: me } = useApi<Me>("/api/me");
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const menuRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => setOpen(false), [pathname]);

  // Narrow-screen menu: Escape closes it and focus returns to the button.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        menuRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    panelRef.current?.querySelector<HTMLElement>("a,button")?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <TooltipProvider>
      <div className="min-h-dvh w-full md:grid md:grid-cols-[240px_1fr]">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[var(--radius-control)] focus:bg-[var(--overlay)] focus:px-3 focus:py-2">
          Skip to content
        </a>

        <aside className="sticky top-0 hidden h-dvh border-r border-[var(--line)] bg-[var(--surface)] md:block">
          <Nav me={me} />
        </aside>

        <header className="sticky top-0 z-30 flex items-center justify-between border-b border-[var(--line)] bg-[var(--surface)] px-2 md:hidden">
          <Link href="/monitors" className="flex min-h-11 items-center px-2 text-base font-semibold">
            Uptime
          </Link>
          <IconButton ref={menuRef} label={open ? "Close menu" : "Open menu"} tooltipSide="bottom" aria-expanded={open} aria-controls="mobile-nav" onClick={() => setOpen((o) => !o)}>
            {open ? <X aria-hidden /> : <Menu aria-hidden />}
          </IconButton>
        </header>
        {open && (
          <div id="mobile-nav" ref={panelRef} className="fixed inset-x-0 top-[49px] bottom-0 z-20 overflow-y-auto border-t border-[var(--line)] bg-[var(--surface)] md:hidden">
            <Nav me={me} onNavigate={() => setOpen(false)} />
          </div>
        )}

        <main id="main" className="min-w-0">
          <div className="page">{children}</div>
        </main>
      </div>
    </TooltipProvider>
  );
}
