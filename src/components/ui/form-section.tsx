import type { ReactNode } from "react";
import { CheckCircle2 } from "lucide-react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/**
 * One numbered group of a long form: a step number and heading above a card of fields.
 * The number gives the form a reading order (what the trade was, how it was executed, what
 * it returned, what you thought) without turning it into a wizard that hides the rest.
 */
export function FormSection({
  id,
  step,
  title,
  description,
  aside,
  children,
  className,
  bodyClassName,
}: {
  id: string;
  step?: number;
  title: ReactNode;
  description?: ReactNode;
  /** Right of the heading: a status, a count, a secondary action. */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  const headingId = `${id}-title`;
  return (
    <section id={id} aria-labelledby={headingId} className={cn("min-w-0 scroll-mt-20", className)}>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-3">
          {step !== undefined ? (
            <span className="data-mono type-meta text-primary tabular-nums" aria-hidden="true">
              {String(step).padStart(2, "0")}
            </span>
          ) : null}
          <div className="min-w-0">
            <h2 id={headingId} className="type-section-title text-on-surface">
              {title}
            </h2>
            {description ? (
              <p className="mt-0.5 type-meta text-on-surface-variant">{description}</p>
            ) : null}
          </div>
        </div>
        {aside ? <div className="flex shrink-0 items-center gap-2">{aside}</div> : null}
      </div>
      <div
        className={cn(
          "rounded-lg border border-outline-variant bg-surface-container-lowest p-4 md:p-5",
          bodyClassName,
        )}
      >
        {children}
      </div>
    </section>
  );
}

/** A label, the control, and an optional hint or error under it. */
export function Field({
  label,
  htmlFor,
  labelId,
  hint,
  required,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  /** For controls named by aria-labelledby (radio groups, custom selects). */
  labelId?: string;
  hint?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2", className)}>
      <Label htmlFor={htmlFor} id={labelId} className="type-value font-medium text-on-surface">
        {label}
        {required ? (
          <span className="ml-1 text-on-surface-variant" aria-hidden="true">
            *
          </span>
        ) : null}
      </Label>
      {children}
      {hint ? <p className="type-meta text-on-surface-variant">{hint}</p> : null}
    </div>
  );
}

export type StepStatus = "done" | "current" | "upcoming";

/**
 * A multi-step flow's progress: one bar per step, filled up to the current one. Each step
 * says its state in words for a screen reader, and the current one carries
 * aria-current="step", so the bar colour is never the only carrier.
 */
export function StepProgress({
  label,
  steps,
  className,
}: {
  label: string;
  steps: { id: string; label: string; status: StepStatus }[];
  className?: string;
}) {
  return (
    <ol
      aria-label={label}
      className={cn("grid gap-2", className)}
      style={{ gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))` }}
    >
      {steps.map(({ id, label: stepLabel, status }, index) => (
        <li
          key={id}
          aria-current={status === "current" ? "step" : undefined}
          className="flex min-w-0 flex-col gap-2"
        >
          <span
            className={cn(
              "h-1 rounded-full",
              status === "upcoming" ? "bg-surface-container-high" : "bg-primary",
            )}
            aria-hidden="true"
          />
          <span className="flex min-w-0 items-center gap-1.5">
            {status === "done" ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <span className="data-mono type-meta text-on-surface-variant" aria-hidden="true">
                {index + 1}
              </span>
            )}
            <span
              className={cn(
                "truncate type-meta",
                status === "upcoming" ? "text-on-surface-variant" : "font-medium text-on-surface",
              )}
            >
              {stepLabel}
            </span>
            <span className="sr-only">
              {status === "done" ? " (done)" : status === "current" ? " (current)" : ""}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}
