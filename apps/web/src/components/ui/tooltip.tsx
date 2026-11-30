"use client";

import * as React from "react";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

/** One provider for the app: a short delay on hover, none when moving between tooltips. */
function TooltipProvider({ children }: { children: React.ReactNode }) {
  return (
    <TooltipPrimitive.Provider delayDuration={300} skipDelayDuration={150}>
      {children}
    </TooltipPrimitive.Provider>
  );
}

/**
 * A real tooltip surface: opens on hover and on keyboard focus, closes on Escape. Opaque, with a
 * hairline border, and it only fades in (opacity, 150 ms), which reduced motion also allows.
 */
function Tooltip({ label, children, side = "top" }: { label: string; children: React.ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          className={cn(
            "z-50 rounded-[var(--radius-control)] border border-[var(--line-strong)] bg-[var(--overlay)] px-2 py-1 text-xs font-medium text-foreground shadow-[var(--shadow-overlay)]",
            // Fades in; closes at once. With no exit animation it can never be left on screen
            // waiting for an animationend that a throttled or hidden page does not fire.
            "data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=instant-open]:animate-in data-[state=instant-open]:fade-in-0 duration-150",
          )}
        >
          {label}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

export { Tooltip, TooltipProvider };
