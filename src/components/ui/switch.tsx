import * as React from "react";
import * as SwitchPrimitives from "@radix-ui/react-switch";

import { cn } from "@/lib/utils";

const Switch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    // Track is h-6 (24px), not h-5 (20px): SC 2.5.8 sets the AA floor for a target
    // at 24x24 CSS px, and 20px missed it. `data-[state=unchecked]:bg-input` is kept
    // deliberately — `--input` is the boundary token that carries 3:1 against both
    // the canvas and a card, so "off" stays a visible control rather than a gap.
    className={cn(
      "peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=unchecked]:bg-input",
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        // The thumb is the one place a shadow earns its keep: it genuinely sits on
        // top of the track. Token elevation, not Tailwind's `shadow-lg`.
        "pointer-events-none block h-5 w-5 rounded-full bg-background shadow-[var(--shadow-elevation-1)] ring-0 transition-transform data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0",
      )}
    />
  </SwitchPrimitives.Root>
));
Switch.displayName = SwitchPrimitives.Root.displayName;

export { Switch };
