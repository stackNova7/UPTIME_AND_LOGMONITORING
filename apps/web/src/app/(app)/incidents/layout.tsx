import type { Metadata } from "next";

// The page is a client component, which cannot export metadata; the tab title lives here.
export const metadata: Metadata = { title: "Incidents" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
