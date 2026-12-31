import { Section, SectionHeading } from "./_shared";

/**
 * Everything the product does today, as an index.
 *
 * Replaces a five-card "Features" grid that under-described the product (it omitted Pine
 * import, stress scenarios, Monte Carlo, comparison, Strategy DNA, broker imports and
 * personal data) and a "Roadmap" that listed three shipped capabilities — the AI builder,
 * Strategy DNA and stress testing — as unavailable. That was the most serious content
 * error on the old page: it undersold the product and misstated its status.
 *
 * Grouped by the job each capability serves, as a ruled reference grid rather than cards.
 * Each line is checked against the code that implements it; the `note` field is where a
 * capability's honest limit goes, and it is rendered, not footnoted.
 */

type Capability = { name: string; body: string; note?: string };
type Group = { title: string; items: ReadonlyArray<Capability> };

const GROUPS: ReadonlyArray<Group> = [
  {
    title: "Research",
    items: [
      {
        // src/components/strategy/builder/GuidedBuilder.tsx, v1/StagedWorkflowBuilder.tsx
        name: "Strategy Builder",
        body: "Indicators, conditions, sessions and risk rules — single-stage, or staged across timeframes.",
      },
      {
        // StrategyConversation.tsx + strategyInterpretService.ts, ChartImportPanel.tsx
        name: "AI-assisted drafting",
        body: "Describe a strategy in words or upload a chart image and get a draft to review. Uncertain readings are shown, not hidden.",
      },
      {
        // src/lib/strategy/pine
        name: "Pine Script import",
        body: "Paste or upload a script; it is parsed statically into the same definition and never run.",
      },
      {
        // create_strategy / save_strategy_version
        name: "Versioned library",
        body: "Every confirmed change is a new, immutable version, so results stay attributable.",
      },
    ],
  },
  {
    title: "Validation",
    items: [
      {
        // src/lib/backtest
        name: "Backtesting engine",
        body: "Conservative fills, per-instrument costs and multi-timeframe reads without look-ahead.",
      },
      {
        // src/lib/stress/scenarios.ts
        name: "Stress scenarios",
        body: "One assumption changed per scenario, shown beside the baseline with the difference.",
      },
      {
        // src/lib/analysis/montecarlo.ts
        name: "Monte Carlo",
        body: "Resampled trade sequences show the range of drawdowns and streaks an edge can produce.",
      },
      {
        // backtests.compare.tsx, strategies.$strategyId_.dna.tsx
        name: "Comparison & Strategy DNA",
        body: "Runs side by side, and a strategy's trades broken down by session and regime.",
      },
    ],
  },
  {
    title: "Review",
    items: [
      {
        // journal.*, journal.import.tsx
        name: "Trading journal",
        body: "Log trades by hand or import a CSV, each linked to the strategy version it followed.",
      },
      {
        // src/components/integrations, supabase/functions/integrations
        name: "Account connections",
        body: "Read-only sync from MetaTrader 5 and supported crypto exchanges.",
        note: "Never places, modifies or closes orders.",
      },
      {
        // analytics.tsx, adherenceService.ts, coachService.ts
        name: "Analytics & AI Coach",
        body: "Adherence scores, the cost of deviations, and plain-language explanations of your own statistics.",
      },
      {
        // routes/data.tsx, src/lib/vie/localImport.ts
        name: "Personal data",
        body: "Bring your own candle files to backtest other instruments. Files stay in your browser.",
      },
      {
        // alertService.ts — no evaluator exists yet; both alert screens say so
        name: "Alerts",
        body: "Save strategy conditions as alerts.",
        note: "Saved only — live monitoring is in development.",
      },
    ],
  },
];

/** What a strategy can be written for, from src/lib/markets/support.ts (mvpBacktestable: true). */
const MARKETS = [
  { group: "Crypto", items: ["BTC/USD", "ETH/USD"] },
  { group: "Forex", items: ["EUR/USD", "GBP/USD", "USD/JPY"] },
] as const;

export function Capabilities() {
  return (
    <Section id="capabilities" labelledBy="capabilities-title" band>
      <SectionHeading
        id="capabilities-title"
        eyebrow="Capabilities"
        title="Everything in the product today."
        lead="No forecasts, no signals, no order routing. The tools to define a strategy, test it honestly and check how you actually trade it."
      />

      <div className="mt-14 grid border-t border-outline-variant md:grid-cols-3">
        {GROUPS.map((group, gi) => (
          <div
            key={group.title}
            className={
              gi > 0 ? "border-outline-variant max-md:border-t md:border-l md:pl-8" : "md:pr-8"
            }
          >
            <h3 className="label-caps pt-6 pb-2 text-primary">{group.title}</h3>
            <dl>
              {group.items.map((item) => (
                <div
                  key={item.name}
                  className="border-b border-outline-variant py-5 last:border-b-0"
                >
                  <dt className="font-display text-base font-semibold text-on-surface">
                    {item.name}
                  </dt>
                  <dd className="mt-1.5 text-sm leading-relaxed text-pretty text-on-surface-variant">
                    {item.body}
                    {item.note ? (
                      <span className="mt-2 flex items-start gap-2 text-xs text-on-surface">
                        <span
                          aria-hidden
                          className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-warning"
                        />
                        {item.note}
                      </span>
                    ) : null}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>

      {/* Markets, stated precisely: which instruments a strategy can name, and what
          personal data adds. Replaces a section of six decorative sparklines. */}
      <div className="mt-14 grid gap-6 rounded-xl border border-outline-variant bg-surface-container-low p-6 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:p-8">
        <div>
          <p className="label-caps text-on-surface-variant">Markets</p>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-on-surface-variant">
            <span className="font-semibold text-on-surface">Crypto and forex.</span> Write
            strategies for the instruments on the right, and test them on your own candle files:
            crypto spot, linear perpetuals and forex pairs.
          </p>
        </div>
        <ul
          className="flex flex-wrap gap-x-8 gap-y-4"
          aria-label="Instruments you can write strategies for"
        >
          {MARKETS.map((m) => (
            <li key={m.group}>
              <p className="type-meta text-on-surface-variant">{m.group}</p>
              <p className="data-mono mt-1 text-sm text-on-surface">{m.items.join(" · ")}</p>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}
