import { Section, SectionHeading } from "./_shared";

/**
 * How FortaFlow treats evidence — the page's trust section.
 *
 * Two halves: what the product commits to (principles, each true of the code), and what
 * no backtest can promise (limits). The old "Trust" section listed six assumptions at
 * equal weight; they are condensed to four here, because the reader needs the shape of
 * the limits, not a methodology paper — the full methodology lives in the app beside each
 * result. The closing statement keeps the regulatory-grade wording intact.
 */

const PRINCIPLES: ReadonlyArray<{ title: string; body: string }> = [
  {
    // src/lib/services/coachService.ts — "LLM explains, Quant Engine computes"
    title: "The engine computes. The AI explains.",
    body: "Every metric comes from the deterministic, tested engine. Language models draft rules and explain results; they never produce a number you are shown.",
  },
  {
    // src/lib/backtest/manifest.ts, inputFingerprint.ts, RunProvenance.tsx
    title: "Every run is reproducible.",
    body: "A run records the strategy version, the data, the costs and the engine version it used, so the same inputs give the same result.",
  },
  {
    // src/lib/strategy/spec/validate.ts, ambiguity.ts
    title: "Nothing is silently defaulted.",
    body: "An unstated rule becomes a question for you, and a rule the engine can't measure is reported, not skipped.",
  },
];

const LIMITS: ReadonlyArray<{ term: string; detail: string }> = [
  {
    term: "Costs are modelled",
    detail:
      "Fees, spread and slippage use the rates you set. Real costs vary by venue and widen in fast or thin markets.",
  },
  {
    term: "Fills are modelled",
    detail:
      "A live order can fill worse, partially or not at all, and a stop can gap through its level.",
  },
  {
    term: "The past is one sample",
    detail:
      "A result describes one historical window. Its trends, volatility and events will not repeat in the same order.",
  },
  {
    term: "Data has limits",
    detail:
      "History covers instruments that exist today, and data quality varies by source. Each run reports its gaps.",
  },
];

export function Methodology() {
  return (
    <Section id="methodology" labelledBy="methodology-title">
      <div className="grid gap-14 lg:grid-cols-2 lg:gap-20">
        <div>
          <SectionHeading
            id="methodology-title"
            eyebrow="Methodology"
            title="Built to be honest about backtests."
            lead="A backtest is evidence about how a rule behaved in the past, under stated assumptions — not a forecast. FortaFlow is designed so you can always see which assumptions those were."
          />
          <ul className="mt-10 space-y-7">
            {PRINCIPLES.map((p, i) => (
              <li key={p.title} className="grid grid-cols-[2rem_minmax(0,1fr)] gap-3">
                <span className="data-mono pt-0.5 text-sm text-primary">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div>
                  <h3 className="font-display text-base font-semibold text-on-surface">
                    {p.title}
                  </h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-pretty text-on-surface-variant">
                    {p.body}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="lg:pt-2">
          <div className="rounded-xl border border-outline-variant bg-surface-container-low">
            <h3 className="label-caps border-b border-outline-variant px-6 py-4 text-on-surface-variant">
              What a backtest can't tell you
            </h3>
            <dl className="divide-y divide-outline-variant">
              {LIMITS.map((l) => (
                <div key={l.term} className="px-6 py-5">
                  <dt className="text-sm font-semibold text-on-surface">{l.term}</dt>
                  <dd className="mt-1 text-sm leading-relaxed text-pretty text-on-surface-variant">
                    {l.detail}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="border-t border-outline-variant px-6 py-5 text-sm leading-relaxed text-on-surface">
              <span className="font-semibold">
                Past simulated results do not predict future performance.
              </span>{" "}
              <span className="text-on-surface-variant">
                Every figure on this page is illustrative and describes no real account or result.
              </span>
            </p>
          </div>
        </div>
      </div>
    </Section>
  );
}
