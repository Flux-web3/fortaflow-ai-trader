import type { LucideIcon } from "lucide-react";
import { ArrowDown, ArrowRight, GitBranch, Scale, Target, TrendingUp } from "lucide-react";
import { Section, SectionHeading } from "./_shared";

/**
 * Differentiation by capability, not adjective.
 *
 * Every row is a "from → to": the informal habit on the left in muted type, the
 * thing the product actually does on the right in body type. The rule for writing
 * these is that the right-hand side must name a mechanism — a distribution, a
 * score, a comparison, a version — because an adjective ("powerful backtesting")
 * would be unfalsifiable and would say the same thing as every competitor.
 *
 * The claims stay measurement-shaped on purpose. FortaFlow reports what happened;
 * it does not find winning strategies and does not tell anyone what to trade.
 */

type Contrast = {
  icon: LucideIcon;
  /** The informal version — what a trader says to themselves. */
  before: string;
  title: string;
  after: string;
};

const CONTRASTS: ReadonlyArray<Contrast> = [
  {
    icon: Target,
    before: "“It felt like a good setup.”",
    title: "Every occurrence, not the memorable ones",
    after:
      "Define the condition once and the backtest returns each time it triggered across the historical period, with the full distribution of outcomes — including the stretch where it did nothing.",
  },
  {
    icon: Scale,
    before: "“I think I follow my plan.”",
    title: "Adherence scoring",
    after:
      "The journal grades each logged trade against the rules you wrote for that strategy — entry, exit, sizing, the conditions you said you would wait for. Discipline becomes a number you can track over time instead of a belief about yourself.",
  },
  {
    icon: TrendingUp,
    before: "“This strategy stopped working.”",
    title: "Tested period against live log",
    after:
      "Compare how the rule behaved in the backtest with how it has behaved in your journal, so you can see which assumption changed rather than guessing whether it is the market or the execution.",
  },
  {
    icon: GitBranch,
    before: "“I changed a few things.”",
    title: "Versioned strategies",
    after:
      "Each edit is a version you can retest and compare side by side, so a change of one variable is attributable — and reversible — instead of disappearing into the strategy's history.",
  },
];

export function WhyFortaFlow({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="why-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="why-title"
        eyebrow="Why FortaFlow"
        title="Intuition becomes evidence"
        lead="The difference isn't a longer feature list. It's that each thing you believe about your trading gets a counterpart you can actually check."
      />

      <ul className="mt-12 border-t border-outline-variant">
        {CONTRASTS.map(({ icon: Icon, before, title, after }) => (
          <li
            key={title}
            className="grid gap-3 border-b border-outline-variant py-8 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.35fr)] md:items-center md:gap-6 lg:gap-10"
          >
            {/* Deliberately at the ladder's BLOCK rung (text-lg / md:text-xl) even
                though it is not a heading: it is a pull quote, and it has to hold the
                left half of the contrast against a right half made of a heading plus a
                paragraph. Muted foreground, so the mechanism on the right stays the
                thing you actually read — the quote is the premise, not the answer. */}
            <p className="font-display text-lg leading-snug text-pretty text-on-surface-variant md:text-xl">
              {before}
            </p>

            <span aria-hidden className="flex items-center text-primary">
              <ArrowDown className="h-4 w-4 md:hidden" strokeWidth={1.75} />
              <ArrowRight className="hidden h-4 w-4 md:block" strokeWidth={1.75} />
            </span>

            <div>
              {/* Spoken glue. It lives inside this column rather than as a sibling so
                  it can't be auto-placed into a grid cell of its own; without it a
                  screen reader hears the quote and the heading as unrelated
                  neighbours and the contrast is lost. */}
              <span className="sr-only">becomes</span>
              <h3 className="flex items-center gap-2 font-display text-base font-semibold text-on-surface">
                <Icon aria-hidden className="h-4 w-4 shrink-0 text-primary" strokeWidth={1.75} />
                {title}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-pretty text-on-surface">{after}</p>
            </div>
          </li>
        ))}
      </ul>

      <p className="mt-8 max-w-2xl text-sm leading-relaxed text-on-surface-variant">
        FortaFlow measures what a rule did and how closely you followed it. It doesn't rank
        strategies for you, place orders, or tell you what to trade — those judgements stay yours.
      </p>
    </Section>
  );
}
