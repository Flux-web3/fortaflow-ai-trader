import type { LucideIcon } from "lucide-react";
import { Brain, Dna, Repeat, Waves } from "lucide-react";
import { Section, SectionHeading } from "./_shared";
import { Badge } from "@/components/ui/badge";

/**
 * The roadmap, kept visibly separate from the product.
 *
 * Two rules govern this section and neither is stylistic. First, the lead states in
 * plain words that nothing below is available today — a visitor who reads only the
 * headings must still not come away thinking they can buy these. Second, every card
 * carries a "Building toward" badge and is written in future tense ("will", "is
 * being built to"), never present tense, because present tense here would be a
 * claim about the shipped product.
 *
 * The cards are also deliberately quieter than the Features cards: dashed outline,
 * transparent surface, muted body copy. The visual hierarchy repeats what the words
 * say, so the distinction survives a skim.
 */

type Direction = {
  icon: LucideIcon;
  title: string;
  body: string;
};

const DIRECTIONS: ReadonlyArray<Direction> = [
  {
    icon: Brain,
    title: "AI Strategy Builder",
    body: "The intention is that you will be able to describe a setup in plain language and have it drafted into structured conditions you can inspect and edit — with the draft always visible as rules, never as a black box you are asked to trust.",
  },
  {
    icon: Dna,
    title: "Strategy DNA",
    body: "This would be a fingerprint of what a strategy actually depends on: which conditions, which sessions and which volatility regimes carry its result, so a strategy that works for one narrow reason would say so.",
  },
  {
    icon: Waves,
    title: "Stress Testing",
    body: "We are working toward re-running a strategy under harsher assumptions — wider spreads, higher costs, shifted volatility — to show what breaks it first, and how far conditions have to move before it stops holding up.",
  },
  {
    icon: Repeat,
    title: "Continuous Learning",
    body: "Longer term, the platform is being built to keep comparing your live journal against the tested version of a strategy and flag where the two diverge, rather than waiting for you to notice the drift yourself.",
  },
];

export function FutureVision({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="future-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="future-title"
        eyebrow="Roadmap"
        title="Where FortaFlow is going"
        lead="The four directions below are what we are building toward. None of them is available today, and none of them is included in the product as it stands — they are here so you can see the direction, not so you can plan around them."
      />

      <ul className="mt-12 grid gap-6 md:grid-cols-2">
        {DIRECTIONS.map(({ icon: Icon, title, body }) => (
          <li
            key={title}
            className="rounded-xl border border-dashed border-outline-variant bg-transparent p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <span className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-outline-variant text-on-surface-variant">
                <Icon aria-hidden className="h-5 w-5" strokeWidth={1.75} />
              </span>
              {/* Every card, without exception — the badge is the honesty marker. */}
              <Badge
                variant="outline"
                className="shrink-0 border-outline-variant whitespace-nowrap text-on-surface-variant"
              >
                Building toward
              </Badge>
            </div>
            <h3 className="mt-4 font-display text-base font-semibold text-on-surface">{title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-pretty text-on-surface-variant">
              {body}
            </p>
          </li>
        ))}
      </ul>

      <p className="mt-8 max-w-2xl text-sm leading-relaxed text-on-surface-variant">
        Roadmap items are not commitments and no timeline is attached to them. What you can use
        today is what the capabilities section describes — nothing on this page depends on the four
        directions above.
      </p>
    </Section>
  );
}
