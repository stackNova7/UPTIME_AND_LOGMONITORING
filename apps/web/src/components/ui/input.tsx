import * as React from "react";
import { cn } from "@/lib/utils";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "min-h-11 w-full min-w-0 rounded-[var(--radius-control)] border border-input bg-[var(--surface)] px-3 py-2 text-base text-foreground outline-none placeholder:text-muted-foreground md:min-h-9 md:text-sm",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:border-[var(--bad-solid)]",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
