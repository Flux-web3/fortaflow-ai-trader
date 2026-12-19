import * as React from "react";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

/**
 * Underlined in-page tabs, drawn like the route-level `SubNav` so sibling views of one
 * object look alike whether they are separate URLs or panels on one page. The pill-track
 * `TabsList` stays for compact toggles inside a panel; these are for page sections.
 *
 * The list scrolls sideways rather than wrapping on a phone, so every tab stays reachable
 * without the row reflowing into two lines of differently sized targets.
 */
export function LineTabsList({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsList>) {
  return (
    <div className="-mx-1 overflow-x-auto border-b border-outline-variant">
      <TabsList
        className={cn(
          "h-auto min-w-max justify-start gap-1 rounded-none bg-transparent p-0 px-1",
          className,
        )}
        {...props}
      />
    </div>
  );
}

export function LineTabsTrigger({
  className,
  ...props
}: React.ComponentPropsWithoutRef<typeof TabsTrigger>) {
  return (
    <TabsTrigger
      className={cn(
        "relative h-10 rounded-none bg-transparent px-3 font-normal text-on-surface-variant hover:text-on-surface",
        "data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-on-surface",
        "data-[state=active]:after:absolute data-[state=active]:after:inset-x-3 data-[state=active]:after:-bottom-px data-[state=active]:after:h-0.5 data-[state=active]:after:rounded-full data-[state=active]:after:bg-primary",
        className,
      )}
      {...props}
    />
  );
}
