import { cn } from "@/lib/utils";

const toneMap = {
  active: "bg-secondary/15 text-secondary border-secondary/30",
  triggered: "bg-destructive/15 text-destructive border-destructive/30",
  paused: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  expired: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  draft: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  archived: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  testing: "bg-primary/15 text-primary border-primary/30",
  complete: "bg-secondary/15 text-secondary border-secondary/30",
  running: "bg-primary/15 text-primary border-primary/30",
  queued: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  failed: "bg-destructive/15 text-destructive border-destructive/30",
  win: "bg-secondary/15 text-secondary border-secondary/30",
  loss: "bg-destructive/15 text-destructive border-destructive/30",
  breakeven: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  // Severity tone rather than a domain status — for "degraded but not broken" results,
  // e.g. a stress scenario that keeps a positive edge but loses most of its expectancy.
  warning: "bg-warning/15 text-warning border-warning/30",
} as const;

export type StatusTone = keyof typeof toneMap;

export function StatusPill({
  status,
  label,
  dot = true,
  className,
}: {
  status: StatusTone;
  label?: string;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide",
        toneMap[status],
        className,
      )}
    >
      {dot ? <span className="h-1.5 w-1.5 rounded-full bg-current" /> : null}
      {label ?? status}
    </span>
  );
}
