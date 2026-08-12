import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function MetricCard({
  label,
  value,
  tone = "neutral",
  hint,
  className,
}: {
  label: string;
  value: ReactNode;
  tone?: "neutral" | "positive" | "negative" | "accent";
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-24 flex-col justify-between rounded-lg border border-outline-variant bg-surface-container p-4",
        className,
      )}
    >
      <span className="label-caps text-on-surface-variant">{label}</span>
      <div className="flex items-end justify-between gap-2">
        <span
          className={cn(
            "data-mono truncate text-[20px] leading-none",
            tone === "positive" && "text-secondary",
            tone === "negative" && "text-destructive",
            tone === "accent" && "text-primary",
            tone === "neutral" && "text-on-surface",
          )}
        >
          {value}
        </span>
        {hint ? <span className="shrink-0 text-[11px] text-on-surface-variant">{hint}</span> : null}
      </div>
    </div>
  );
}

export function StatRow({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: ReactNode;
  tone?: "neutral" | "positive" | "negative";
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <span className="min-w-0 truncate text-[13px] text-on-surface-variant">{label}</span>
      <span
        className={cn(
          "data-mono shrink-0 text-[13px]",
          tone === "positive" && "text-secondary",
          tone === "negative" && "text-destructive",
          tone === "neutral" && "text-on-surface",
        )}
      >
        {value}
      </span>
    </div>
  );
}
