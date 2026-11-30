"use client";

import * as React from "react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";

/**
 * A square, icon-only button. `label` is both its accessible name and its tooltip, so the two can
 * never drift apart: write it as the verb-first label the button would have had ("Delete channel
 * #ops"). Pass the icon as children, marked aria-hidden.
 */
const IconButton = React.forwardRef<HTMLButtonElement, React.ComponentProps<typeof Button> & { label: string; tooltipSide?: "top" | "bottom" | "left" | "right" }>(
  function IconButton({ label, tooltipSide, children, ...props }, ref) {
    return (
      <Tooltip label={label} side={tooltipSide}>
        <Button ref={ref} variant="ghost" size="icon" aria-label={label} {...props}>
          {children}
        </Button>
      </Tooltip>
    );
  },
);

export { IconButton };
