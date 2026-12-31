import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { usePresentationEvent } from "@/hooks/use-presentation-event";
import { useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  Crosshair,
  RotateCcw,
  ScrollText,
  ShieldCheck,
} from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { StatRow } from "@/components/ui/metric-card";
import {
  Callout,
  Frame,
  MetaItem,
  PageHeader,
  ReportSection,
  StatStrip,
  type StatItem,
} from "@/components/ui/report";
import { RunNav } from "@/components/backtest/RunNav";
import { Button } from "@/components/ui/button";
import { DrawdownChart, EquityCurveChart, RDistributionChart } from "@/components/charts";
import { ProvenanceUnavailable, RunProvenance } from "@/components/backtest/RunProvenance";
import { TradeChartPanel } from "@/components/backtest/TradeChartPanel";
import { RunAssumptions } from "@/components/backtest/RunAssumptions";
import { auditFor, metricText, moneyLabel } from "@/lib/backtest/metricView";
import { backtestService } from "@/lib/services";
import { runIntegrityNotices, type RunNotice } from "@/lib/backtest/runIntegrity";
import { storedRunSameBar, sameBarSentence } from "@/lib/backtest/sameBar";
import { count, currency, percent, ratio, shortDate, rMultiple, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

const CAVEAT_LABEL = {
  cagr: "CAGR",
  sharpe: "Sharpe",
  sortino: "Sortino",
  calmar: "Calmar",
  profitFactor: "Profit factor",
  riskReward: "Risk / reward",
} as const;

const EXIT_REASON_LABEL: Record<string, string> = {
  stop: "Stop",
  "stop-same-bar-as-target": "Stop (bar also hit target)",
  target: "Target",
  "gap-through-stop": "Gap through stop",
  "gap-through-target": "Gap through target",
  "time-exit": "Time exit",
  "day-end": "Day end",
  "exit-rule": "Exit rule",
  "end-of-data": "End of data",
};

export const Route = createFileRoute("/backtests/$backtestId")({
  head: () => ({
    meta: [
      { title: "Backtest results — FortaFlow" },
      {
        name: "description",
        content:
          "Equity curve, drawdown, R-multiple distribution, session breakdown, risk-adjusted ratios and full test provenance for a single backtest run.",
      },
      { property: "og:title", content: "Backtest results — FortaFlow" },
      { property: "og:description", content: "Full performance breakdown for one strategy run." },
    ],
  }),
  component: BacktestDetail,
});

/**
 * Below this, the page is describing a sample rather than a strategy.
 *
 * 30 is the floor lib/backtest/summary.ts already uses for the same judgement, so the
 * caution shown here and the wording of the run summary agree instead of contradicting
 * each other. It is the conventional point at which a mean is treated as stable.
 */
const MEANINGFUL_SAMPLE = 30;

/**
 * Expectancy in R at two decimals. It lives in the 0.0x–0.5x range, where the shared
 * helper's one-decimal default prints +0.16R and +0.24R identically — so the option is
 * the point, not a local reimplementation of it.
 */
const expectancyR = (value: number) => rMultiple(value, { digits: 2 });

/**
 * What each integrity notice says, and how loudly.
 *
 * The result stays on screen under all of them, which is a deliberate difference from the
 * stress-test page's guards. There the numbers were arithmetic on a denominator that did not
 * exist, so showing them was showing nothing. Here the metrics are the engine's own output,
 * computed in full before the first write and correct about the run it performed — what is in
 * doubt is whether the record of that run survived being saved. Withholding a correct equity
 * curve because its trade log came back short would destroy the only copy the trader has. So
 * each notice names which part not to trust and leaves the rest legible.
 *
 * The copy names the sections rather than pointing at them ("the headline metrics", not "the
 * figures above"), because the banners sit between the header and the metric grid and every
 * section they qualify is below them.
 */
/** Severity of a run notice; carried by the Callout's rule and icon as well as its wording. */
type NoticeTone = "warning" | "failed";

function runNoticeCopy(notice: RunNotice): { title: string; body: string; tone: NoticeTone } {
  switch (notice.kind) {
    case "unfinished":
      return {
        tone: "warning",
        title: `This run is still recorded as ${notice.status}, and nothing is going to finish it.`,
        body:
          "A backtest is replayed inside the request that asked for it — there is no queue and no " +
          "worker, so a run left at this status was abandoned rather than left in progress. The " +
          "engine had already finished when this row was written, so the headline metrics are its " +
          "real output; what is unproven is whether the writes after that one landed. Run it " +
          "again if you need a record you can rely on.",
      };
    case "failed":
      return {
        tone: "failed",
        title: "This run failed while saving.",
        body:
          "The strategy was replayed and the headline metrics came out of that replay, but a " +
          "write failure was recorded afterwards, so part of the run is not on file. Read the " +
          "trade log and the chart as incomplete rather than as what the strategy did.",
      };
    case "trade-count-mismatch": {
      const gap = Math.abs(notice.expected - notice.saved);
      const missing = notice.saved < notice.expected;
      return {
        tone: "failed",
        title: missing
          ? `${count(gap)} of this run's ${count(notice.expected)} trades are not on file.`
          : `The trade log holds ${count(gap)} more trades than this run's metrics counted.`,
        body:
          `The headline metrics were computed by the engine across ${count(notice.expected)} ` +
          `trades. The trade log, the chart and the R-multiple distribution are drawn from the ` +
          `${count(notice.saved)} that came back from storage. Each is accurate about its own ` +
          `source, which is why they disagree — and it means this run cannot be reproduced from ` +
          `what was saved.`,
      };
    }
  }
}

function BacktestDetail() {
  const { backtestId } = Route.useParams();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["backtest", backtestId],
    queryFn: () => backtestService.get(backtestId),
  });

  usePresentationEvent("backtest_result_viewed", data?.status === "complete" ? data.id : undefined);

  // Declared before the early returns so the hook order is the same on every render —
  // a loading page and a loaded page must call the same hooks in the same sequence.
  // The chart and the trade log share this: picking a row draws that trade's levels.
  const [selectedTradeId, setSelectedTradeId] = useState<string | null>(null);

  if (isLoading) {
    return (
      <AppShell title="Backtest">
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading backtest results</span>
          <Skeleton className="h-96 rounded-lg" />
        </div>
      </AppShell>
    );
  }

  // A failed request and a backtest that does not exist are different facts, and the
  // page used to render the second for both. A trader looking at "not found" after a
  // dropped connection deletes the wrong thing next.
  if (isError) {
    return (
      <AppShell title="Backtest">
        <Panel className="border-destructive py-16 text-center">
          <h2 className="type-section-title text-on-surface">Could not load these results</h2>
          <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
            The request for this backtest did not come back. The run itself is unaffected — this is
            the page failing to fetch it, not the result being lost.
          </p>
          <Button className="mt-6" onClick={() => void refetch()}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        </Panel>
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Backtest">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Backtest not found</h2>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const m = data.metrics;
  const d = data.diagnostics;
  const thinSample = m.totalTrades < MEANINGFUL_SAMPLE;
  // FFB-012: every metric is rendered through its audit, so an undefined metric reads "n/a"
  // with its reason instead of the stand-in number stored for it.
  const audit = auditFor(data);
  const detailById = new Map((d?.tradeDetails ?? []).map((t) => [t.id, t]));
  const mt = (key: Parameters<typeof metricText>[1], formatted: string) =>
    metricText(audit, key, formatted);
  const accountCcy = d?.sizing?.accountCurrency ?? null;
  const moneyIndicative = d?.sizing?.indicative ?? true;
  const money = (v: number) =>
    moneyLabel(v, accountCcy, (x) => currency(x)) + (moneyIndicative ? " (indicative)" : "");

  // Whether this row is a trustworthy record of the run it describes. Two independent things
  // can be wrong — the write sequence and the saved trade log — so this is a list, and it is
  // rendered above the metric grid because it changes how to read everything in it.
  const notices = runIntegrityNotices(data);
  // Owner decision A + E: the stop-first same-bar rule stays, and how many trades it decided is
  // stated beside the result rather than left to the fill-model appendix.
  const sameBar = storedRunSameBar(data);

  // Skipped rules change what every other number on the page means, so the panel
  // explaining them goes above the charts when there are any. With nothing skipped
  // it is reference material and belongs after the result.
  const provenanceFirst = (d?.skippedConditions?.length ?? 0) > 0;
  const provenance = d ? (
    <RunProvenance
      diagnostics={d}
      periodStart={data.periodStart}
      periodEnd={data.periodEnd}
      maxDrawdownPct={m.maxDrawdownPct}
    />
  ) : (
    <ProvenanceUnavailable />
  );

  const stats: StatItem[] = [
    {
      label: "Net return",
      value: percent(m.netReturnPct, { sign: true }),
      tone: m.netReturnPct > 0 ? "positive" : m.netReturnPct < 0 ? "negative" : "neutral",
    },
    {
      label: "Profit factor",
      value: mt("profitFactor", ratio(m.profitFactor)).text,
      ...(!mt("profitFactor", "").available ? { hint: "undefined" } : {}),
    },
    { label: "Win rate", value: mt("winRate", percent(m.winRate)).text },
    {
      label: "Max drawdown",
      value: mt("maxDrawdownPct", percent(m.maxDrawdownPct)).text,
      tone: mt("maxDrawdownPct", "").available ? "negative" : "neutral",
    },
    {
      label: "Expectancy",
      value: expectancyR(m.expectancy),
      tone: m.expectancy > 0 ? "positive" : m.expectancy < 0 ? "negative" : "neutral",
    },
    // Trade count sits in the headline row: it decides how much the other five are worth,
    // and a reader who never scrolls has to see it.
    {
      label: "Trades",
      value: count(m.totalTrades),
      ...(thinSample ? { tone: "warning" as const, hint: "small sample" } : {}),
    },
  ];

  return (
    <AppShell title="Backtest">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/backtests", label: "Backtests" }}
          eyebrow={<>Backtest · v{data.strategyVersion}</>}
          title={data.strategyName}
          meta={
            <>
              <MetaItem mono>{data.instrument}</MetaItem>
              <MetaItem mono>{data.timeframe}</MetaItem>
              <MetaItem>
                {shortDate(data.periodStart)} – {shortDate(data.periodEnd)}
              </MetaItem>
              <MetaItem>{currency(data.initialCapital)} start</MetaItem>
              <MetaItem>{percent(data.riskPerTradePct)} risk per trade</MetaItem>
            </>
          }
          actions={
            <>
              <Button asChild size="sm" variant="outline">
                <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                  View strategy
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link to="/backtests/$backtestId/stress-test" params={{ backtestId }}>
                  <ShieldCheck className="h-4 w-4" /> Stress test
                </Link>
              </Button>
            </>
          }
        >
          <RunNav backtestId={backtestId} />
        </PageHeader>

        {notices.length ? (
          <div className="flex flex-col gap-2">
            {notices.map((notice) => {
              const copy = runNoticeCopy(notice);
              return (
                <Callout
                  key={notice.kind}
                  tone={copy.tone === "failed" ? "danger" : "warning"}
                  title={copy.title}
                >
                  {copy.body}
                </Callout>
              );
            })}
            {/*
              One action for the stack rather than one per notice: every notice has the same
              remedy — run the test again — and repeating it would imply separate fixes.
            */}
            <div>
              <Button asChild size="sm" variant="outline">
                <Link to="/backtests/new">
                  <RotateCcw className="h-4 w-4" /> Run this test again
                </Link>
              </Button>
            </div>
          </div>
        ) : null}

        <div className="flex flex-col gap-4">
          <StatStrip items={stats} />
          {thinSample ? (
            <Callout
              tone="warning"
              title={`${count(m.totalTrades)} ${m.totalTrades === 1 ? "trade" : "trades"} is too small a sample to judge this strategy on.`}
            >
              Every figure here is arithmetic on those {count(m.totalTrades)} results, so the win
              rate, the profit factor and the drawdown could each move a long way on one more trade.
              Around {MEANINGFUL_SAMPLE} trades is where these numbers start to describe the rules
              rather than the sample. Test a longer period or a second instrument before changing
              how you trade.
            </Callout>
          ) : null}
          {sameBar.affected > 0 ? (
            <Callout tone="info" title="Same-bar exits were decided by the stop-first rule.">
              {sameBarSentence(sameBar)}
            </Callout>
          ) : (
            <p className="text-sm text-on-surface-variant">{sameBarSentence(sameBar)}</p>
          )}
          {/*
            "Run summary", not "AI summary": the paragraph is computed from this run's own
            metrics in lib/backtest/summary.ts. Set as a lead paragraph under the numbers it
            explains, with a rule rather than a box.
          */}
          <figure className="border-l-2 border-primary pl-4">
            <figcaption className="label-caps flex items-center gap-2 text-on-surface-variant">
              <ScrollText className="h-3.5 w-3.5" aria-hidden="true" /> Run summary
            </figcaption>
            <p className="mt-2 max-w-4xl type-value leading-relaxed text-on-surface">
              {data.aiSummary}
            </p>
          </figure>
        </div>

        {provenanceFirst ? provenance : null}

        <ReportSection
          id="performance"
          title="Performance"
          description={
            d
              ? `${count(m.totalTrades)} trades over ${count(d.barsTested)} bars. Equity above, distance below its running peak underneath.`
              : `${count(m.totalTrades)} trades.`
          }
        >
          <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
            {/* Equity and drawdown share one frame and one time axis, so a dip in the curve
                and its depth below the peak line up vertically instead of living in two
                cards a scroll apart. */}
            <Frame
              title="Equity"
              meta={currency(data.initialCapital) + " start"}
              bodyClassName="p-0"
            >
              <div className="px-2 pt-4">
                <EquityCurveChart data={data.equityCurve} height={280} />
              </div>
              <div className="border-t border-outline-variant px-2 pb-2 pt-3">
                <p className="label-caps px-2 pb-1 text-on-surface-variant">Drawdown</p>
                <DrawdownChart data={data.equityCurve} height={130} />
              </div>
            </Frame>

            <div className="flex min-w-0 flex-col gap-6">
              <div>
                <p className="label-caps mb-1 text-on-surface-variant">Trade statistics</p>
                <div className="divide-y divide-outline-variant/70">
                  <StatRow
                    label="Average R"
                    value={rMultiple(m.avgR)}
                    tone={m.avgR > 0 ? "positive" : m.avgR < 0 ? "negative" : "neutral"}
                  />
                  <StatRow
                    label="Average win"
                    value={mt("avgWin", money(m.avgWin)).text}
                    tone="positive"
                  />
                  <StatRow
                    label="Average loss"
                    value={mt("avgLoss", money(m.avgLoss)).text}
                    tone="negative"
                  />
                  <StatRow
                    label="Risk / reward"
                    value={mt("riskReward", `1 : ${ratio(m.riskReward)}`).text}
                  />
                  <StatRow label="Max winning streak" value={count(m.maxWinningStreak)} />
                  <StatRow label="Max losing streak" value={count(m.maxLosingStreak)} />
                </div>
              </div>
              {/*
                Separate from the list above because these answer a different question: not
                how much, but how much per unit of risk taken — what makes two strategies
                comparable at all.
              */}
              <div>
                <p className="label-caps mb-1 text-on-surface-variant">
                  Risk-adjusted · annualised, risk-free 0
                </p>
                <div className="divide-y divide-outline-variant/70">
                  <StatRow
                    label="CAGR"
                    value={mt("cagr", percent(m.cagr, { sign: true })).text}
                    tone={
                      mt("cagr", "").available
                        ? m.cagr > 0
                          ? "positive"
                          : m.cagr < 0
                            ? "negative"
                            : "neutral"
                        : "neutral"
                    }
                  />
                  <StatRow label="Sharpe" value={mt("sharpe", ratio(m.sharpe)).text} />
                  <StatRow label="Sortino" value={mt("sortino", ratio(m.sortino)).text} />
                  <StatRow label="Calmar" value={mt("calmar", ratio(m.calmar)).text} />
                </div>
                <ul
                  className="mt-3 flex flex-col gap-1 type-meta text-on-surface-variant"
                  data-testid="metric-caveats"
                >
                  {(["cagr", "sharpe", "sortino", "calmar", "profitFactor", "riskReward"] as const)
                    .map((k) => [k, mt(k, "")] as const)
                    .filter(([, v]) => v.note)
                    .map(([k, v]) => (
                      <li key={k}>
                        <span className="font-semibold text-on-surface">{CAVEAT_LABEL[k]}:</span>{" "}
                        {v.note}
                      </li>
                    ))}
                </ul>
                <p className="mt-3 type-meta text-on-surface-variant">
                  Sortino counts only losing days in the denominator, so it reads higher than Sharpe
                  for a strategy whose good days are the volatile ones. Calmar divides CAGR by the
                  worst drawdown along the way.
                </p>
              </div>
            </div>
          </div>
        </ReportSection>

        <ReportSection
          id="distribution"
          title="Distribution"
          description="How the results were spread, and where in the trading day they came from."
        >
          <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Frame title="R-multiple distribution" meta="trades per bucket">
              <RDistributionChart data={data.rDistribution} />
            </Frame>
            <Frame title="By session" bodyClassName="p-0">
              {data.sessionBreakdown.length === 0 ? (
                <p className="p-4 type-value text-on-surface-variant">
                  No trades to attribute to a session yet.
                </p>
              ) : (
                <table className="w-full text-left">
                  <thead>
                    <tr className="border-b border-outline-variant">
                      <th className="label-caps px-4 py-2.5 font-normal text-on-surface-variant">
                        Session
                      </th>
                      <th className="label-caps px-4 py-2.5 text-right font-normal text-on-surface-variant">
                        Trades
                      </th>
                      <th className="label-caps px-4 py-2.5 text-right font-normal text-on-surface-variant">
                        Win rate
                      </th>
                      <th className="label-caps px-4 py-2.5 text-right font-normal text-on-surface-variant">
                        Net R
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.sessionBreakdown.map((row) => (
                      <tr
                        key={row.session}
                        className="border-b border-outline-variant/70 last:border-0"
                      >
                        <td className="px-4 py-2.5 type-value text-on-surface">{row.session}</td>
                        <td className="data-mono px-4 py-2.5 text-right type-value text-on-surface-variant">
                          {count(row.trades)}
                        </td>
                        <td className="data-mono px-4 py-2.5 text-right type-value text-on-surface-variant">
                          {percent(row.winRate)}
                        </td>
                        <td
                          className={cn(
                            "data-mono px-4 py-2.5 text-right type-value",
                            toneFor(row.netR),
                          )}
                        >
                          {rMultiple(row.netR)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Frame>
          </div>
        </ReportSection>

        {/*
          Price chart before the trade log: the candles say where each trade happened, and a
          trader checking whether the rules did something sane looks at the entries first.
          Picking a row in the log draws that trade's levels on the chart.
        */}
        <ReportSection
          id="trades"
          title="Trades"
          description={
            data.trades.length
              ? `${count(data.trades.length)} trades, oldest first. Select one to draw it on the chart.`
              : "No trades"
          }
        >
          <div className="flex flex-col gap-6">
            <TradeChartPanel
              backtest={data}
              selectedTradeId={selectedTradeId}
              onClearSelection={() => setSelectedTradeId(null)}
            />
            <Frame
              title="Trade log"
              meta={data.trades.length ? `${count(data.trades.length)} rows` : undefined}
              bodyClassName="p-0"
            >
              {data.trades.length === 0 ? (
                // A strategy whose rules never all aligned is a real and useful answer, but
                // an empty table looks like a broken page. Say which of the two it is.
                <p className="p-4 type-value text-on-surface-variant">
                  The rules never all aligned on the same bar over this period, so there was nothing
                  to trade. That is a result rather than an error: the conditions are stricter than
                  the market offered here. Loosening one of them, widening the date range, or
                  dropping to a finer timeframe are the three things that change it.
                </p>
              ) : (
                <div className="max-h-[520px] overflow-auto">
                  <table className="w-full min-w-[980px] text-left">
                    <thead className="sticky top-0 z-10 bg-surface-container-lowest">
                      <tr className="border-y border-outline-variant">
                        {[
                          "Date",
                          "Instrument",
                          "Side",
                          "Entry",
                          "Exit",
                          "Why closed",
                          "Size",
                          "Costs",
                          "R",
                          "P&L",
                        ].map((h) => (
                          <th
                            key={h}
                            className="label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant"
                          >
                            {h}
                          </th>
                        ))}
                        {/*
                        The chart column is headed for screen readers but not visually: the
                        per-row button already says what it does, and a "CHART" label above a
                        column of identical icons is noise a sighted trader has to read past.
                      */}
                        <th scope="col" className="px-5 py-3">
                          <span className="sr-only">Show on chart</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.trades.map((trade) => {
                        const selected = trade.id === selectedTradeId;
                        const detail = detailById.get(trade.id);
                        const toggle = () => setSelectedTradeId(selected ? null : trade.id);
                        return (
                          <tr
                            key={trade.id}
                            /* Row hover has to clear both the panel it sits on (container) and the
                             sticky thead above it (surface-raised, which is byte-identical to
                             container-high), so the step goes to container-highest.

                             The row click is a convenience for the mouse. The real control is
                             the button in the last cell — a <tr> cannot be focused or activated
                             from the keyboard, and faking it with tabIndex would put a row in
                             the tab order announcing none of what it does. */
                            onClick={toggle}
                            className={cn(
                              "cursor-pointer border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-highest",
                              selected && "bg-surface-container-highest",
                            )}
                          >
                            <td
                              className={cn(
                                "whitespace-nowrap py-2.5 pr-5 type-meta text-on-surface-variant",
                                /* The selected row carries a solid accent bar in the gutter. It
                                 sits inside the existing 20px padding so nothing shifts when the
                                 selection moves, and it is a second, non-colour cue on top of the
                                 surface step and the button's changed label (WCAG 1.4.1). */
                                selected ? "border-l-[3px] border-l-primary pl-[17px]" : "pl-5",
                              )}
                            >
                              {shortDate(trade.date)}
                            </td>
                            <td className="data-mono px-5 py-2.5 type-value text-on-surface">
                              {trade.instrument}
                            </td>
                            {/*
                            Side is a direction, not an outcome. This cell used to paint every
                            short red and every long green, which tells a trader their profitable
                            shorts lost money — the one colour pair on this page that has to mean
                            P&L and nothing else. The arrow carries the direction, so it does not
                            rest on colour either (WCAG 1.4.1).
                          */}
                            <td className="px-5 py-2.5 type-meta font-semibold uppercase text-on-surface-variant">
                              <span className="inline-flex items-center gap-1.5">
                                {trade.direction === "long" ? (
                                  <ArrowUpRight
                                    className="h-3.5 w-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ArrowDownRight
                                    className="h-3.5 w-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                                {trade.direction}
                              </span>
                            </td>
                            <td className="data-mono px-5 py-2.5 type-value text-on-surface-variant">
                              {trade.entry}
                            </td>
                            <td className="data-mono px-5 py-2.5 type-value text-on-surface-variant">
                              {trade.exit}
                            </td>
                            {/* AC-009.5: why the trade closed, its size and its costs. Runs before
                              engine 1.5.0 did not record them, so the cells say "—". */}
                            <td className="whitespace-nowrap px-5 py-2.5 type-meta text-on-surface-variant">
                              {detail
                                ? (EXIT_REASON_LABEL[detail.exitReason] ?? detail.exitReason)
                                : "—"}
                            </td>
                            <td className="data-mono whitespace-nowrap px-5 py-2.5 type-meta text-on-surface-variant">
                              {detail?.quantity != null
                                ? `${detail.quantity} ${detail.quantityUnit === "lot" ? "lots" : "coins"}`
                                : detail
                                  ? "indicative"
                                  : "—"}
                            </td>
                            <td className="data-mono whitespace-nowrap px-5 py-2.5 type-meta text-on-surface-variant">
                              {detail ? money(detail.spreadAndSlippage + detail.commission) : "—"}
                            </td>
                            <td
                              className={cn(
                                "data-mono px-5 py-2.5 type-value",
                                toneFor(trade.rMultiple),
                              )}
                            >
                              {rMultiple(trade.rMultiple)}
                            </td>
                            <td
                              className={cn("data-mono px-5 py-2.5 type-value", toneFor(trade.pnl))}
                            >
                              {currency(trade.pnl, { sign: true })}
                            </td>
                            <td className="px-5 py-2.5 text-right">
                              <button
                                type="button"
                                aria-pressed={selected}
                                /* Names the trade, not the row number — "Show trade on chart"
                                 forty times over is unusable in a screen reader's element list. */
                                aria-label={
                                  selected
                                    ? `Hide ${trade.direction} ${trade.instrument} on ${shortDate(trade.date)} on the chart`
                                    : `Show ${trade.direction} ${trade.instrument} on ${shortDate(trade.date)} on the chart`
                                }
                                onClick={(event) => {
                                  // Without this the row handler fires too and toggles back.
                                  event.stopPropagation();
                                  toggle();
                                }}
                                className={cn(
                                  "inline-flex items-center gap-1.5 rounded-md px-2 py-1 type-meta transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-container",
                                  selected
                                    ? "bg-primary/15 text-primary"
                                    : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface",
                                )}
                              >
                                <Crosshair className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                <span aria-hidden="true">{selected ? "Shown" : "Chart"}</span>
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Frame>
          </div>
        </ReportSection>

        <ReportSection
          id="assumptions"
          title="Assumptions and provenance"
          description="What this run assumed, what it evaluated, and how to reproduce it."
        >
          <div className="flex flex-col gap-6">
            {d ? <RunAssumptions diagnostics={d} /> : null}
            {provenanceFirst ? null : provenance}
          </div>
        </ReportSection>
      </div>
    </AppShell>
  );
}
