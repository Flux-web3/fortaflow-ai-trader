import type { LucideIcon } from "lucide-react";
import { Fragment } from "react";
import {
  ArrowDown,
  ArrowRight,
  BarChart3,
  Blocks,
  FlaskConical,
  Repeat,
  Search,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Section, SectionHeading } from "./_shared";
import { useReveal } from "./useReveal";

/**
 * The working cycle the product is built around: Analyze, Build, Test,
 * Understand, Evolve.
 *
 * Two details are load-bearing. The steps are an ordered list, because the order
 * *is* the content — a reader using a screen reader should hear "3 of 5", not five
 * unrelated cards. And the connectors are `aria-hidden` list items rather than
 * text, because "arrow" announced four times conveys nothing that the ordering
 * doesn't already carry.
 */

type LoopStepData = {
  name: string;
  icon: LucideIcon;
  body: string;
  /** Test is the brand's emphasis, so exactly one step carries the accent. */
  accent?: boolean;
};

const LOOP_STEPS: ReadonlyArray<LoopStepData> = [
  {
    name: "Analyze",
    icon: Search,
    body: "Start from an observation about a market, a session or a setup.",
  },
  {
    name: "Build",
    icon: Blocks,
    body: "Express it as structured IF / AND / THEN conditions.",
  },
  {
    name: "Test",
    icon: FlaskConical,
    body: "Run it over historical data and see every occurrence, not the memorable ones.",
    accent: true,
  },
  {
    name: "Understand",
    icon: BarChart3,
    body: "Read the distribution: win rate, expectancy, drawdown, and where it broke down.",
  },
  {
    name: "Evolve",
    icon: Repeat,
    body: "Change one variable, retest, and keep what survives.",
  },
];

/**
 * One step, with its own reveal so the row assembles left-to-right.
 *
 * This is a separate component purely so the hook is called at the top level of a
 * component rather than inside a loop. The stagger is a static function of the
 * index — no randomness, no clock — so the server and client render identically.
 */
function LoopStep({ step, index }: { step: LoopStepData; index: number }) {
  const { ref, shown } = useReveal<HTMLLIElement>();
  const Icon = step.icon;

  return (
    <li
      ref={ref}
      style={{ transitionDelay: shown ? `${index * 70}ms` : "0ms" }}
      className={cn(
        "rounded-xl border bg-surface-container-low p-4 lg:min-w-0 lg:flex-1 lg:basis-0",
        "transition-all duration-500 ease-out",
        step.accent ? "border-primary/40" : "border-outline-variant",
        shown ? "translate-y-0 opacity-100" : "translate-y-3 opacity-0",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          aria-hidden
          className={cn(
            "inline-flex rounded-lg bg-surface-container p-1.5",
            step.accent ? "text-primary" : "text-on-surface-variant",
          )}
        >
          <Icon className="h-4 w-4" strokeWidth={1.75} />
        </span>
        <span aria-hidden className="data-mono text-xs text-on-surface-variant">
          {`0${index + 1}`}
        </span>
      </div>
      <h3
        className={cn(
          "mt-3 font-display text-sm font-semibold",
          step.accent ? "text-primary" : "text-on-surface",
        )}
      >
        {/* The visible numeral is decorative, and Tailwind's `list-style: none`
            makes some screen readers drop list semantics entirely — so the step
            number is restated for assistive tech, where the order is the content. */}
        <span className="sr-only">{`Step ${index + 1} of ${LOOP_STEPS.length}: `}</span>
        {step.name}
      </h3>
      <p className="mt-1.5 text-sm leading-relaxed text-on-surface-variant">{step.body}</p>
    </li>
  );
}

export function CoreLoop({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="loop-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="loop-title"
        eyebrow="Analyze. Test. Evolve."
        title="The loop that replaces guessing"
        lead="FortaFlow is built around one working cycle. Each pass turns a little more intuition into something you can point at — and the loop is the product, not a feature of it."
        align="center"
      />

      <ol className="mt-12 flex flex-col items-stretch gap-3 lg:flex-row lg:items-stretch lg:gap-2">
        {LOOP_STEPS.map((step, index) => (
          <Fragment key={step.name}>
            {index > 0 ? (
              <li
                aria-hidden
                className="flex shrink-0 items-center justify-center text-on-surface-variant lg:px-0.5"
              >
                <ArrowDown className="h-4 w-4 lg:hidden" strokeWidth={1.75} />
                <ArrowRight className="hidden h-4 w-4 lg:block" strokeWidth={1.75} />
              </li>
            ) : null}
            <LoopStep step={step} index={index} />
          </Fragment>
        ))}
      </ol>
    </Section>
  );
}
