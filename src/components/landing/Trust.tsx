import type { LucideIcon } from "lucide-react";
import {
  AlertTriangle,
  Clock,
  Coins,
  Layers,
  Scale,
  ShieldCheck,
  TrendingDown,
} from "lucide-react";
import { Section, SectionHeading } from "./_shared";

/**
 * The backtesting-honesty section.
 *
 * This is a credibility section, so it is deliberately the plainest block on the page:
 * no product visuals, no numbers, no call to action, and no marketing verbs. It states
 * what a simulation assumes and therefore what it cannot tell you. Overselling here
 * would undermine every number shown in the showcase above, so the tone stays factual
 * to the point of being dry — that is the intended effect, not an omission.
 */

type Assumption = {
  icon: LucideIcon;
  term: string;
  detail: string;
};

const ASSUMPTIONS: ReadonlyArray<Assumption> = [
  {
    icon: Coins,
    term: "Fees",
    detail:
      "Costs are modelled at a fixed rate per side. Real fees vary by venue, by fee tier, and by instrument, and they change over time — so a result is only as accurate as the rate it assumed.",
  },
  {
    icon: TrendingDown,
    term: "Slippage",
    detail:
      "Slippage is modelled as a fixed allowance per trade. In practice it widens in fast markets, at low liquidity and around scheduled news, which is exactly when many rules trigger.",
  },
  {
    icon: Scale,
    term: "Spread",
    detail:
      "The spread is assumed at a typical level for the instrument. It is not constant through the session, not identical across brokers, and it widens at rollover and on thin books.",
  },
  {
    icon: Clock,
    term: "The tested period",
    detail:
      "A result describes the specific window it ran over. That window contained particular trends, volatility regimes and events, and those conditions will not repeat in the same order or the same proportions.",
  },
  {
    icon: Layers,
    term: "Execution assumptions",
    detail:
      "Fills are modelled — for example at the next bar's open. A live order may be filled at a worse price, filled only partially, or not filled at all, and a stop may gap straight through its level.",
  },
  {
    icon: ShieldCheck,
    term: "Look-ahead and survivorship",
    detail:
      "A test uses only the information available at the moment of the signal, so results are not inflated by hindsight. It still cannot account for instruments, pairs or venues that no longer exist.",
  },
];

export function Trust({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="trust-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="trust-title"
        eyebrow="Honesty about backtests"
        title="What a backtest can and can't tell you"
        lead="A simulation is a model of the past under stated assumptions. It is evidence about how a rule behaved historically, given those assumptions — not a forecast of what it will do next."
      />

      {/*
        A definition list is the honest markup here: each item is a term and its
        definition. The grid is applied to the <dl> itself and each pair is wrapped in a
        <div>, which keeps dt/dd as valid dl children while still letting the pairs
        become grid items.
      */}
      <dl className="mt-12 grid gap-x-8 gap-y-6 md:grid-cols-2">
        {ASSUMPTIONS.map(({ icon: Icon, term, detail }) => (
          <div key={term} className="flex gap-3">
            <span
              aria-hidden
              className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-outline-variant bg-surface-container text-on-surface-variant"
            >
              <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <dt className="font-display text-sm font-semibold text-on-surface">{term}</dt>
              <dd className="mt-1 text-sm leading-relaxed text-on-surface-variant">{detail}</dd>
            </div>
          </div>
        ))}
      </dl>

      <div className="mt-10 rounded-xl border border-outline-variant bg-surface-container p-5 md:mt-12 md:p-6">
        <div className="flex gap-3 md:gap-4">
          <AlertTriangle aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-on-surface-variant" />
          <div className="min-w-0 space-y-3 text-sm leading-relaxed text-on-surface">
            <p>
              <span className="font-semibold">
                Past simulated results do not predict future performance.
              </span>{" "}
              A backtest is a historical measurement under the assumptions listed above. Any figure
              shown anywhere on this page is illustrative sample data, produced for demonstration,
              and describes no real account and no real result.
            </p>
            <p>
              FortaFlow is a research, backtesting and trade-journaling tool for crypto and forex.
              It does not execute trades, it is not a broker or an exchange, it does not hold funds,
              and it does not provide financial, investment or tax advice. Decisions you make with
              it, and the risk they carry, remain your own.
            </p>
          </div>
        </div>
      </div>
    </Section>
  );
}
