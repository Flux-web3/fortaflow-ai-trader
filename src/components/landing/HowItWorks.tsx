import type { LucideIcon } from "lucide-react";
import { BookOpen, Blocks, FlaskConical, Repeat } from "lucide-react";
import { Section, SectionHeading } from "./_shared";

/**
 * The practical four-step summary, and the target of the top nav's "How it works"
 * link — hence the required `id="how"` anchor on the section.
 *
 * CoreLoop argues *why* the cycle exists; this section is the plain operational
 * answer to "what would I actually do here on day one". It is intentionally the
 * lighter of the two: four steps, one line each, no connectors and no motion, so
 * a reader skimming for the mechanics gets them without re-reading the argument.
 */

type Step = {
  numeral: string;
  name: string;
  icon: LucideIcon;
  body: string;
};

const STEPS: ReadonlyArray<Step> = [
  {
    numeral: "01",
    name: "Research",
    icon: BookOpen,
    body: "Bring an idea — a pair that behaves differently in the London session, a setup you keep noticing, a rule you were taught.",
  },
  {
    numeral: "02",
    name: "Build",
    icon: Blocks,
    body: "Turn it into structured conditions in the strategy builder, so what you mean is written down precisely enough to run.",
  },
  {
    numeral: "03",
    name: "Test",
    icon: FlaskConical,
    body: "Backtest it over historical data and read the result as it came out, including the periods you would rather skip past.",
  },
  {
    numeral: "04",
    name: "Evolve",
    icon: Repeat,
    body: "Adjust one thing, run it again, and keep the version that holds up. Every run stays on record for comparison.",
  },
];

export function HowItWorks({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section id="how" labelledBy="how-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="how-title"
        eyebrow="Getting started"
        title="How it works"
        lead="Four steps, in the order you would actually take them. Nothing here requires code, and nothing here places a trade."
      />

      <ol className="mt-12 grid gap-8 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map(({ numeral, name, icon: Icon, body }) => (
          <li key={numeral} className="border-t border-outline-variant pt-5">
            <div className="flex items-baseline gap-3">
              <span aria-hidden className="data-mono text-2xl leading-none text-primary/60">
                {numeral}
              </span>
              <Icon
                aria-hidden
                className="h-4 w-4 shrink-0 self-center text-on-surface-variant"
                strokeWidth={1.75}
              />
            </div>
            <h3 className="mt-3 font-display text-base font-semibold text-on-surface">
              <span className="sr-only">{`Step ${numeral}: `}</span>
              {name}
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">{body}</p>
          </li>
        ))}
      </ol>
    </Section>
  );
}
