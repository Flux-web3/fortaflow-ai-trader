import type { ReactNode } from "react";
import { EquityCurveChart, MonthlyReturnsChart, RDistributionChart } from "@/components/charts";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import {
  BUILDER_RULES,
  MONTHLY_RETURNS,
  R_DISTRIBUTION,
  RESEARCH_EQUITY,
  RUN_ASSUMPTIONS,
  SESSION_BREAKDOWN,
  SHOWCASE_EQUITY,
  SHOWCASE_METRICS,
} from "./demo-data";
import { DemoCard, Section, SectionHeading } from "./_shared";

/**
 * The product showcase — three recreations of real working surfaces.
 *
 * These are rebuilt in the page's own components rather than screenshotted, so they
 * stay legible at 375px, stay accessible, and cannot silently show a stale build. The
 * data behind them is deterministic module data from `./demo-data`, and every card is
 * a `DemoCard`, which means every number on screen sits under an "Illustrative" chip.
 *
 * The middle card deliberately shows a candidate that did not earn confidence. A
 * marketing instinct would cut it; keeping it is the honest version of the argument,
 * because a testing tool that only ever produces winners is not a testing tool.
 */

/**
 * Builder configuration labels. These are settings the user chose, not results the
 * platform measured, which is why they live here as static strings rather than in the
 * shared demo dataset.
 */
const BUILDER_SCOPE: ReadonlyArray<{ label: string; value: string }> = [
  { label: "Instrument", value: "BTC/USDT" },
  { label: "Timeframe", value: "H4" },
  { label: "Direction", value: "Long only" },
  { label: "Risk per trade", value: "1.0%" },
  { label: "Position sizing", value: "Fixed fractional" },
];

/**
 * The per-card heading. `DemoCard` renders its own `title` into a `<p>`, so the real
 * heading level lives here in the card body instead — a heading nested inside a
 * paragraph would be invalid markup.
 */
function CardHeading({ children, lead }: { children: ReactNode; lead?: ReactNode | undefined }) {
  return (
    <div className="mb-5 max-w-xl">
      <h3 className="font-display text-lg font-semibold tracking-tight text-on-surface md:text-xl">
        {children}
      </h3>
      {lead ? <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">{lead}</p> : null}
    </div>
  );
}

/** An inner panel inside a card — the sub-surfaces a real application window has. */
function Panel({
  label,
  children,
  className,
}: {
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn("rounded-lg border border-outline-variant bg-surface-container p-4", className)}
    >
      <p className="label-caps mb-2 text-on-surface-variant">{label}</p>
      {children}
    </div>
  );
}

/**
 * A captioned chart slot. The `w-full min-w-0` matters: the charts are Recharts
 * `ResponsiveContainer`s, which measure their parent, and a flex or grid child without
 * `min-w-0` refuses to shrink below its content and overflows on a narrow viewport.
 */
function ChartFrame({
  label,
  children,
  note,
}: {
  label: string;
  children: ReactNode;
  note?: string | undefined;
}) {
  return (
    <div className="w-full min-w-0">
      <p className="label-caps mb-2 text-on-surface-variant">{label}</p>
      <div className="w-full min-w-0">{children}</div>
      {note ? <p className="mt-2 type-meta text-on-surface-variant">{note}</p> : null}
    </div>
  );
}

/** Card 1 — the strategy builder, mid-edit. */
function BuilderCard() {
  return (
    <DemoCard
      eyebrow="Strategy builder"
      title="EMA pullback · BTC/USDT · 4H"
      headerRight={<StatusPill status="draft" label="Draft" />}
    >
      <CardHeading lead="A rule written as structured conditions can be replayed over history exactly as written. A rule written as a note to yourself can only be remembered.">
        Build the rule, not a note to yourself.
      </CardHeading>

      {/* Same ratio as the results card below, deliberately: the two cards stack
          directly on top of one another, and two different splits made the right
          panel's edge step inward between them for no reason a reader could name. */}
      <div className="grid gap-6 lg:grid-cols-[1.4fr_0.6fr]">
        <div className="min-w-0">
          <p className="label-caps mb-2 text-on-surface-variant">Rule set</p>
          {/* rounded-lg, not -xl: this sits inside a rounded-lg DemoCard, and a 12px
              inner corner bulges past the 8px curve containing it. */}
          <div className="divide-y divide-outline-variant overflow-hidden rounded-lg border border-outline-variant bg-surface-container">
            {BUILDER_RULES.map((rule) => (
              <div
                key={`${rule.kind}-${rule.text}`}
                className="flex items-start gap-3 px-3 py-2.5 md:px-4"
              >
                <span
                  className={cn(
                    "data-mono mt-px w-11 shrink-0 rounded-md border px-1.5 py-0.5 text-center text-xs font-semibold tracking-wide",
                    // Both keywords are neutral chips one surface step apart, with THEN
                    // — the consequence, and the only keyword that changes the meaning
                    // of the line — carrying the brighter type and the brighter border.
                    //
                    // The old pair differed ONLY by a `bg-primary/10` wash on IF/AND,
                    // which measures 1.21:1 against the card in dark mode and 1.17:1 in
                    // light: the distinction was invisible in both schemes, so this read
                    // as one undifferentiated column. It also made a syntax token look
                    // like a status. The words themselves are what actually distinguish
                    // these, so the styling can afford to be quiet — but it has to be
                    // *visible*, hence a real border on each rather than a fill on one.
                    rule.kind === "THEN"
                      ? "border-outline bg-surface-container-highest text-on-surface"
                      : "border-outline-variant bg-surface-container-high text-on-surface-variant",
                  )}
                >
                  {rule.kind}
                </span>
                <span className="data-mono min-w-0 text-xs leading-relaxed text-on-surface md:text-sm">
                  {rule.text}
                </span>
              </div>
            ))}
          </div>
          <p className="mt-2 type-meta text-on-surface-variant">
            Conditions are stored as data, so a change is a new version of the rule rather than a
            different memory of it.
          </p>
        </div>

        <Panel label="Risk and scope" className="min-w-0 self-start">
          <div className="divide-y divide-outline-variant">
            {BUILDER_SCOPE.map((item) => (
              <StatRow key={item.label} label={item.label} value={item.value} />
            ))}
          </div>
        </Panel>
      </div>
    </DemoCard>
  );
}

/**
 * Card 2 — a completed run on a candidate that did not hold up.
 *
 * The equity curve here is flat by design. The point of the card is that a null result
 * is a result, and that a run is only interpretable next to the assumptions it used —
 * hence the assumptions panel sitting immediately beside the chart rather than in a
 * footnote.
 */
function ResearchCard() {
  return (
    <DemoCard
      eyebrow="Backtest run"
      title="Candidate: RSI reversion · EUR/USD · H1"
      headerRight={<StatusPill status="complete" label="Complete" />}
    >
      <CardHeading lead="A run that goes nowhere still answers the question you asked. It tells you this rule, over this window, under these costs, did not do what you hoped.">
        Read the result honestly, including the boring ones.
      </CardHeading>

      <div className="grid gap-6 lg:grid-cols-[1.4fr_0.6fr]">
        <div className="min-w-0">
          <ChartFrame label="Equity curve · candidate run">
            <EquityCurveChart data={RESEARCH_EQUITY} height={200} />
          </ChartFrame>
          <p className="mt-3 text-sm leading-relaxed text-on-surface-variant">
            This run is close to flat once fees and slippage are applied — which is a useful result,
            not a failed one. Knowing an idea doesn&apos;t hold up is the point of testing it, and
            it is far cheaper to learn here than in a live account.
          </p>
        </div>

        <Panel label="This run's settings" className="min-w-0 self-start">
          <div className="divide-y divide-outline-variant">
            {RUN_ASSUMPTIONS.map((item) => (
              <StatRow key={item.label} label={item.label} value={item.value} />
            ))}
          </div>
          {/* The panel label says "this run's" and this note says it again in a
              sentence, because this panel is the one place on the page whose *form* is
              misleading on its own: a fees / slippage / fill-model readout is exactly
              how a real product states its cost model, so a reader can absorb these
              four figures as FortaFlow's defaults — or as market rates — without ever
              deciding to. They are inputs a user picks per run, and the values here were
              chosen to make one sample legible. Naming them as inputs is also what makes
              the "records its assumptions" claim beside them true rather than
              decorative. */}
          <p className="mt-3 text-xs leading-relaxed text-on-surface-variant">
            These are inputs chosen for this one illustrative run — not FortaFlow defaults, and not
            a market rate. Every run records the figures it used, because a result without its
            assumptions isn&apos;t reproducible, and isn&apos;t evidence.
          </p>
        </Panel>
      </div>
    </DemoCard>
  );
}

/**
 * Session breakdown as a real table — three related series across four labelled
 * columns is tabular data, and a screen reader should be able to say "Asia, net R,
 * minus 2.1R" rather than read a wall of divs.
 *
 * The Asia row is negative and stays negative. A breakdown that only ever shows
 * winning sessions would be worthless for deciding when not to trade.
 */
function SessionTable() {
  return (
    <div className="w-full min-w-0 overflow-x-auto">
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">
          Illustrative performance by trading session: trades, win rate and net R for London, New
          York and Asia.
        </caption>
        <thead>
          <tr className="border-b border-outline-variant">
            <th scope="col" className="label-caps py-2 pr-3 font-medium text-on-surface-variant">
              Session
            </th>
            <th
              scope="col"
              className="label-caps py-2 pr-3 text-right font-medium text-on-surface-variant"
            >
              Trades
            </th>
            <th
              scope="col"
              className="label-caps py-2 pr-3 text-right font-medium text-on-surface-variant"
            >
              Win rate
            </th>
            <th
              scope="col"
              className="label-caps py-2 text-right font-medium text-on-surface-variant"
            >
              Net R
            </th>
          </tr>
        </thead>
        <tbody>
          {SESSION_BREAKDOWN.map((row) => {
            const negative = row.netR.trim().startsWith("-");
            return (
              <tr key={row.session} className="border-b border-outline-variant last:border-0">
                <th
                  scope="row"
                  className="type-value py-2.5 pr-3 font-medium whitespace-nowrap text-on-surface"
                >
                  {row.session}
                </th>
                <td className="data-mono type-value py-2.5 pr-3 text-right text-on-surface">
                  {row.trades}
                </td>
                <td className="data-mono type-value py-2.5 pr-3 text-right text-on-surface">
                  {row.winRate}
                </td>
                <td
                  className={cn(
                    "data-mono type-value py-2.5 text-right",
                    // Colour is a second cue only: every figure in this column carries an
                    // explicit "+" or "-" in the string itself (1.4.1).
                    negative ? "text-destructive" : "text-secondary",
                  )}
                >
                  {row.netR}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Card 3 — the analytics view for a completed run. */
function ResultsCard() {
  return (
    <DemoCard
      eyebrow="Backtest result"
      title="EMA pullback · BTC/USDT · 4H · 18 months"
      headerRight={<StatusPill status="complete" label="Complete" />}
    >
      <CardHeading lead="The same rule measured over every occurrence in the window, so the average is an average and not a highlight reel.">
        Every occurrence, not the memorable ones.
      </CardHeading>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {SHOWCASE_METRICS.map((metric) => (
          <MetricCard
            key={metric.label}
            label={metric.label}
            value={metric.value}
            tone={metric.tone}
            {...(metric.hint ? { hint: metric.hint } : {})}
          />
        ))}
      </div>

      <div className="mt-6">
        <ChartFrame
          label="Equity curve · 18 months"
          note="Drawdown is part of the same series. A curve shown without its worst stretch is only half the result."
        >
          <EquityCurveChart data={SHOWCASE_EQUITY} height={240} />
        </ChartFrame>
      </div>

      <div className="mt-6 grid gap-6 md:grid-cols-2">
        <ChartFrame label="R-multiple distribution">
          <RDistributionChart data={R_DISTRIBUTION} height={190} />
        </ChartFrame>
        <ChartFrame label="Monthly returns">
          <MonthlyReturnsChart data={MONTHLY_RETURNS} height={190} />
        </ChartFrame>
      </div>

      <div className="mt-6">
        <Panel label="Breakdown by session">
          <SessionTable />
          {/* No `leading-relaxed`: `type-meta` carries its own line-height, and twMerge
              cannot tell that a custom @utility is a font-size/leading pair, so the two
              would both survive and resolve by stylesheet order rather than intent. */}
          <p className="mt-3 type-meta text-on-surface-variant">
            The Asia session is net negative in this sample. Segments like that are shown as
            measured, because knowing where a rule performs worst is the part that changes what you
            do next.
          </p>
        </Panel>
      </div>
    </DemoCard>
  );
}

export function Showcase({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    // Owns `#product`, the top bar's "Product" target and the hero's "Explore the
    // product" CTA. Hero deliberately gave the anchor up: "Product" should land on the
    // recreated builder, research and results surfaces rather than scrolling the reader
    // back to a hero they are already looking at. Only one element may carry the id.
    <Section id="product" labelledBy="showcase-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="showcase-title"
        eyebrow="Inside the product"
        title="The actual working surfaces"
        lead="These are recreations of the views you work in — the builder, a research run and a completed result — populated with illustrative sample data. They are not screenshots of anyone's account, and the numbers in them describe nothing real."
      />

      <div className="mt-12 space-y-8 md:space-y-10">
        <BuilderCard />
        <ResearchCard />
        <ResultsCard />
      </div>
    </Section>
  );
}
