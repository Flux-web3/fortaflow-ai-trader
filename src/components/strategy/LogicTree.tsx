import { cn } from "@/lib/utils";
import type { StrategyCondition } from "@/lib/types";

const joinTone: Record<StrategyCondition["join"], string> = {
  IF: "bg-primary/15 text-primary border-primary/30",
  AND: "bg-surface-container-high text-on-surface-variant border-outline-variant",
  OR: "bg-warning/15 text-warning border-warning/30",
};

/** Vertical IF / AND / THEN logic tree with connecting rail — matches the design's structure view. */
export function LogicTree({
  conditions,
  outcome,
  className,
}: {
  conditions: StrategyCondition[];
  outcome?: { label: string; value: string };
  className?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <div className="absolute bottom-6 left-[19px] top-3 w-px bg-outline-variant" aria-hidden />
      <ul className="flex flex-col gap-3">
        {conditions.map((condition) => (
          <li key={condition.id} className="relative flex gap-3">
            <span
              className={cn(
                "z-10 mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-md border text-[10px] font-bold uppercase",
                joinTone[condition.join],
              )}
            >
              {condition.join}
            </span>
            <div className="min-w-0 flex-1 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3">
              <div className="label-caps text-on-surface-variant">{condition.category}</div>
              <p className="mt-1 text-sm text-on-surface">
                <span className="data-mono text-primary">{condition.subject}</span>{" "}
                <span className="text-on-surface-variant">
                  {condition.operator.replace(/_/g, " ")}
                </span>{" "}
                <span className="data-mono text-on-surface">{condition.value}</span>
              </p>
              {condition.note ? (
                <p className="mt-1 text-[12px] text-on-surface-variant">{condition.note}</p>
              ) : null}
            </div>
          </li>
        ))}
        {outcome ? (
          <li className="relative flex gap-3">
            <span className="z-10 mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-secondary/40 bg-secondary/15 text-[10px] font-bold uppercase text-secondary">
              Then
            </span>
            <div className="min-w-0 flex-1 rounded-lg border border-secondary/40 bg-secondary/10 px-4 py-3">
              <div className="label-caps text-secondary">{outcome.label}</div>
              <p className="data-mono mt-1 text-sm text-secondary">{outcome.value}</p>
            </div>
          </li>
        ) : null}
      </ul>
    </div>
  );
}
