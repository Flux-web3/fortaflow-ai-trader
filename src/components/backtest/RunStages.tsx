import { Check, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * What a backtest is doing right now, while it does it.
 *
 * WHY A CHECKLIST AND NOT A PROGRESS BAR
 * A bar implies a known fraction. Nothing in the run knows one: `runBacktest` is a
 * synchronous loop over the bars with no callback, so any percentage this screen drew
 * would be a timer wearing the costume of telemetry — the exact thing the app shell
 * removed a session dot for. A checklist can only claim what it can attest to, which
 * is which awaited step the route is currently inside.
 *
 * WHY THE STAGES ARE COARSE
 * `backtestService.run` is one opaque await from here. The route splits off the price
 * fetch so that step is genuinely observable (see backtests.new.tsx), and everything
 * after it — replay, metrics, the three inserts — lands in one stage, because the
 * boundaries between them are not visible from the UI. Naming them separately would
 * mean guessing when each began. The durable fix is an `onStage` callback in
 * backtestService.run; until that exists, four honest words beat a fake bar.
 *
 * WHY THE LIST IS HIDDEN FROM SCREEN READERS
 * A live region containing every step re-reads all of them each time one changes,
 * so four short stages become a paragraph read four times. The `sr-only` line is the
 * one sentence that actually changed, and it is what gets announced.
 */

export interface RunStage {
  id: string;
  label: string;
  /** One line of real detail — a bar count, a source name. Never filler. */
  detail?: string | undefined;
}

export function RunStages({
  stages,
  activeIndex,
  className,
}: {
  stages: readonly RunStage[];
  /** Index of the step currently running. Earlier steps render as done. */
  activeIndex: number;
  className?: string;
}) {
  const active = stages[activeIndex];
  const announcement = active
    ? `Backtest running. Step ${activeIndex + 1} of ${stages.length}: ${active.label}.` +
      (active.detail ? ` ${active.detail}.` : "")
    : "";

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy={activeIndex < stages.length}
      className={cn(
        "rounded-lg border border-outline-variant bg-surface-container-low p-4",
        className,
      )}
    >
      <p className="sr-only">{announcement}</p>
      <ol aria-hidden="true" className="flex flex-col gap-2.5">
        {stages.map((stage, index) => {
          const done = index < activeIndex;
          const current = index === activeIndex;
          return (
            <li key={stage.id} className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                {done ? (
                  <Check className="h-4 w-4 text-success" />
                ) : current ? (
                  <Loader2 className="h-4 w-4 animate-spin text-on-surface" />
                ) : (
                  <span className="h-1.5 w-1.5 rounded-full bg-outline" />
                )}
              </span>
              <div className="min-w-0">
                <p
                  className={cn(
                    "type-value",
                    done || current ? "text-on-surface" : "text-on-surface-variant",
                  )}
                >
                  {stage.label}
                </p>
                {stage.detail ? (
                  <p className="mt-0.5 type-meta text-on-surface-variant">{stage.detail}</p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
