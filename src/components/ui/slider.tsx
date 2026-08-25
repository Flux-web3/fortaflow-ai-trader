import * as React from "react";
import * as SliderPrimitive from "@radix-ui/react-slider";

import { cn } from "@/lib/utils";

const Slider = React.forwardRef<
  React.ElementRef<typeof SliderPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SliderPrimitive.Root
    ref={ref}
    className={cn("relative flex w-full touch-none select-none items-center", className)}
    {...props}
  >
    {/* The unfilled track is a real surface step, not `bg-primary/20`. A 20% violet
        wash over a 0.13 canvas is neither violet nor a legible track; a neutral
        `--surface-container-highest` lets the primary range read as the fill. */}
    <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-surface-container-highest">
      <SliderPrimitive.Range className="absolute h-full bg-primary" />
    </SliderPrimitive.Track>
    {/* Thumb boundary is `--input`, not `border-primary/50`: at the filled end a
        violet ring on a violet range disappears, and `--input` is the neutral
        boundary token that holds 3:1 against the range and the track alike. */}
    <SliderPrimitive.Thumb className="block h-4 w-4 rounded-full border-2 border-input bg-background transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50" />
  </SliderPrimitive.Root>
));
Slider.displayName = SliderPrimitive.Root.displayName;

export { Slider };
