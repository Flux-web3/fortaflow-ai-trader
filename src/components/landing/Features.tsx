import type { LucideIcon } from "lucide-react";
import { BarChart3, Blocks, FlaskConical, Library, LineChart } from "lucide-react";
import { IconTile, Section, SectionHeading } from "./_shared";
import { cn } from "@/lib/utils";

/**
 * What the product does today — present tense only.
 *
 * This section is the honest inventory: five capabilities that exist in the MVP,
 * each described by the mechanism it provides rather than the outcome it might
 * produce. Anything aspirational belongs in FutureVision, which badges every card
 * "Building toward"; the two sections must never blur, because a visitor deciding
 * whether to sign up is entitled to know which half they are buying.
 *
 * Each description names an artefact — structured conditions, an equity curve, a
 * distribution, a version — so the claim is checkable. No adjectives about power,
 * no promises about returns.
 */

type Feature = {
  icon: LucideIcon;
  title: string;
  body: string;
  /** The 5th card sits alone on the last row of a 3-col grid, so it spans two. */
  wide?: boolean;
};

const FEATURES: ReadonlyArray<Feature> = [
  {
    icon: Blocks,
    title: "Strategy Builder",
    body: "Express an idea as structured IF / AND / THEN conditions — indicators, sessions, timeframes and risk rules — stored as data rather than as notes you have to interpret later.",
  },
  {
    icon: FlaskConical,
    title: "Backtesting",
    body: "Run a strategy over historical data and get an equity curve, an R-multiple distribution and a session breakdown of where the result actually came from.",
  },
  {
    icon: BarChart3,
    title: "Performance Analytics",
    body: "Win rate, profit factor, expectancy and maximum drawdown, computed from every occurrence of your rule rather than the handful you remember.",
  },
  {
    icon: LineChart,
    title: "Strategy Visualization",
    body: "See the logic and its results together, so you can tell which condition is carrying the result and which one is along for the ride.",
  },
  {
    icon: Library,
    title: "Strategy Library",
    body: "Save, version and organise your strategies, so changing one is a comparison against what came before instead of a replacement for it.",
    wide: true,
  },
];

export function Features({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    // The `id` is load-bearing: the top nav and the hero's secondary CTA both
    // scroll here, so it must stay "features".
    <Section id="features" labelledBy="features-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="features-title"
        eyebrow="What FortaFlow does today"
        title="Built for testing, not predicting"
        lead="These five capabilities are in the product now. Between them they take a trading idea from a sentence in your head to a structured rule with a measured history — no forecasts, no signals, no order routing."
      />

      {/* A list, not a stack of divs: five sibling capabilities are enumerable
          content, so a screen reader should be told how many there are. */}
      <ul className="mt-12 grid gap-6 md:grid-cols-2 lg:grid-cols-3">
        {FEATURES.map(({ icon: Icon, title, body, wide }) => (
          <li
            key={title}
            className={cn(
              // bg-surface-container rather than -low so the card still reads as a
              // card whichever tone the page composer hands this section.
              "rounded-xl border border-outline-variant bg-surface-container p-5 md:p-6",
              // Five cards divide badly into both two and three columns, so the last
              // one spans the remainder at each breakpoint rather than sitting alone
              // in a half- or third-width cell with dead space beside it.
              wide ? "md:col-span-2 lg:col-span-2" : undefined,
            )}
          >
            <IconTile icon={Icon} className="mb-4" />
            <h3 className="font-display text-base font-semibold text-on-surface">{title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-pretty text-on-surface-variant">
              {body}
            </p>
          </li>
        ))}
      </ul>

      <p className="mt-8 max-w-2xl text-sm leading-relaxed text-on-surface-variant">
        FortaFlow is a research, backtesting and journaling platform. It is not a broker, it places
        no trades, and nothing in it is financial advice.
      </p>
    </Section>
  );
}
