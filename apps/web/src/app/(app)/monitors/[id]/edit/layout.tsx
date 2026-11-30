import type { Metadata } from "next";

// The page is a client component, which cannot export metadata; the tab title lives here.
// Nested under monitors/layout, so the root layout's "%s · Uptime" template no longer reaches here.
export const metadata: Metadata = { title: { absolute: "Edit monitor · Uptime" } };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
