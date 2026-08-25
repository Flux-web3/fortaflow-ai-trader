"use client";

import * as React from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";

import { cn } from "@/lib/utils";

const Progress = React.forwardRef<
  React.ElementRef<typeof ProgressPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>
>(({ className, value, ...props }, ref) => (
  <ProgressPrimitive.Root
    ref={ref}
    // Track was `bg-primary/20`, the same fragile-tint problem as the slider: a 20%
    // violet over a near-black host is neither violet nor a legible track, so "how
    // full is this" rested on a boundary you could barely see. A neutral surface step
    // lets the `bg-primary` fill carry the value.
    className={cn(
      "relative h-2 w-full overflow-hidden rounded-full bg-surface-container-highest",
      className,
    )}
    {...props}
  >
    <ProgressPrimitive.Indicator
      className="h-full w-full flex-1 bg-primary transition-transform"
      style={{ transform: `translateX(-${100 - (value || 0)}%)` }}
    />
  </ProgressPrimitive.Root>
));
Progress.displayName = ProgressPrimitive.Root.displayName;

export { Progress };
