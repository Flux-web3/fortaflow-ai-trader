import { cn } from "@/lib/utils";

// Pills are outline + label, with no tint fill. The `/15` fills these tones used to
// carry were a real SC 1.4.3 failure in dark mode, not a stylistic quibble: a 15%
// wash LIGHTENS the backdrop under already-light text, which pulled every coloured
// tone under the 4.5:1 floor for 11px text — primary 4.27, secondary 4.47,
// destructive 4.11, warning 4.36. Dropping the fill puts the same labels at
// 9.10-11.56:1 in dark and 5.62-7.69:1 in light. Borders are full strength because
// at `/30` they measured ~1.34:1 in light mode, i.e. no visible pill at all.
const toneMap = {
  active: "border-secondary text-secondary",
  triggered: "border-destructive text-destructive",
  paused: "border-outline-variant text-on-surface-variant",
  expired: "border-outline-variant text-on-surface-variant",
  draft: "border-outline-variant text-on-surface-variant",
  archived: "border-outline-variant text-on-surface-variant",
  // In-progress tones take `--primary` as a STROKE only. It is a fill, a stroke and a
  // ring, never text — so the ring carries "this is running" and the label stays
  // neutral. (For the record it would have passed contrast as text: 10.13:1 dark,
  // 7.69:1 light. This is the token-role rule, not a contrast fix.)
  testing: "border-primary text-on-surface",
  running: "border-primary text-on-surface",
  complete: "border-secondary text-secondary",
  queued: "border-outline-variant text-on-surface-variant",
  failed: "border-destructive text-destructive",
  win: "border-secondary text-secondary",
  loss: "border-destructive text-destructive",
  breakeven: "border-outline-variant text-on-surface-variant",
  // Severity tone rather than a domain status — for "degraded but not broken" results,
  // e.g. a stress scenario that keeps a positive edge but loses most of its expectancy.
  warning: "border-warning text-warning",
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
