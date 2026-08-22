import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Dices, ScrollText, ShieldCheck } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { DrawdownChart, EquityCurveChart, RDistributionChart } from "@/components/charts";
import { ProvenanceUnavailable, RunProvenance } from "@/components/backtest/RunProvenance";
import { backtestService } from "@/lib/services";
import { currency, percent, shortDate, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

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

function BacktestDetail() {
  const { backtestId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["backtest", backtestId],
    queryFn: () => backtestService.get(backtestId),
  });

  if (isLoading) {
    return (
      <AppShell title="Backtest">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Backtest">
        <Panel className="py-16 text-center">
          <h2 className="font-display text-lg font-semibold text-on-surface">Backtest not found</h2>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const m = data.metrics;
  const d = data.diagnostics;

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

  return (
    <AppShell title="Backtest Results">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to backtests
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate font-display text-xl font-bold text-on-surface">
                {data.strategyName}
              </h2>
              <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
                v{data.strategyVersion} · {data.instrument} · {data.timeframe} ·{" "}
                {shortDate(data.periodStart)} – {shortDate(data.periodEnd)} ·{" "}
                {currency(data.initialCapital)} start · {percent(data.riskPerTradePct)} risk
              </p>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button asChild size="sm" variant="outline" className="hidden md:inline-flex">
                <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                  View strategy
                </Link>
              </Button>
              <Button asChild size="sm" variant="outline">
                <Link to="/backtests/$backtestId/monte-carlo" params={{ backtestId }}>
                  <Dices className="h-4 w-4" /> Monte Carlo
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link to="/backtests/$backtestId/stress-test" params={{ backtestId }}>
                  <ShieldCheck className="h-4 w-4" /> Stress test
                </Link>
              </Button>
            </div>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard
            label="Net return"
            value={percent(m.netReturnPct, { sign: true })}
            tone={m.netReturnPct >= 0 ? "positive" : "negative"}
          />
          <MetricCard label="Profit factor" value={m.profitFactor.toFixed(2)} tone="accent" />
          <MetricCard label="Win rate" value={percent(m.winRate)} />
          <MetricCard label="Max drawdown" value={percent(m.maxDrawdownPct)} tone="negative" />
        </div>

        <Panel className="border-primary/30 bg-primary/5">
          <div className="flex items-center gap-2">
            <ScrollText className="h-4 w-4 shrink-0 text-primary" />
            {/*
              Labelled "Run summary" and not "AI summary" because it is not one. The
              paragraph is computed from this run's own metrics in lib/backtest/summary.ts.
              The label it replaced sat above a hardcoded claim about the London session
              that was printed regardless of the result.
            */}
            <span className="label-caps text-primary">Run summary</span>
          </div>
          <p className="mt-3 max-w-4xl text-[13px] leading-relaxed text-on-surface-variant">
            {data.aiSummary}
          </p>
        </Panel>

        {provenanceFirst ? provenance : null}

        <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="flex flex-col gap-6">
            <Panel>
              <PanelHeader
                title="Equity curve"
                subtitle={
                  d
                    ? `${m.totalTrades} trades over ${d.barsTested.toLocaleString("en-US")} bars`
                    : `${m.totalTrades} trades`
                }
              />
              <div className="pt-4">
                <EquityCurveChart data={data.equityCurve} />
              </div>
            </Panel>
            <Panel>
              <PanelHeader
                title="Drawdown"
                subtitle="Peak-to-trough decline over the test period"
              />
              <div className="pt-4">
                <DrawdownChart data={data.equityCurve} />
              </div>
            </Panel>
          </div>

          <div className="flex flex-col gap-6">
            <Panel>
              <PanelHeader title="Metrics" />
              <div className="divide-y divide-outline-variant pt-2">
                <StatRow label="Total trades" value={m.totalTrades} />
                <StatRow
                  label="Average R"
                  value={rMultiple(m.avgR)}
                  tone={m.avgR >= 0 ? "positive" : "negative"}
                />
                <StatRow label="Average win" value={currency(m.avgWin)} tone="positive" />
                <StatRow label="Average loss" value={currency(m.avgLoss)} tone="negative" />
                <StatRow label="Expectancy" value={currency(m.expectancy, { sign: true })} />
                <StatRow label="Risk / reward" value={`1 : ${m.riskReward.toFixed(2)}`} />
                <StatRow label="Max winning streak" value={m.maxWinningStreak} />
                <StatRow label="Max losing streak" value={m.maxLosingStreak} />
              </div>
            </Panel>

            {/*
              Split from the panel above because these four answer a different question.
              Net return says how much; these say how much per unit of the risk taken to
              get it, which is what makes two strategies comparable at all.
            */}
            <Panel>
              <PanelHeader
                title="Risk-adjusted return"
                subtitle="Annualised, risk-free rate assumed 0"
              />
              <div className="divide-y divide-outline-variant pt-2">
                <StatRow
                  label="CAGR"
                  value={percent(m.cagr, { sign: true })}
                  tone={m.cagr >= 0 ? "positive" : "negative"}
                />
                <StatRow label="Sharpe" value={m.sharpe.toFixed(2)} />
                <StatRow label="Sortino" value={m.sortino.toFixed(2)} />
                <StatRow label="Calmar" value={m.calmar.toFixed(2)} />
              </div>
              <p className="mt-3 text-[12px] leading-relaxed text-on-surface-variant">
                Sortino counts only losing days in the denominator, so it reads higher than Sharpe
                for a strategy whose good days are the volatile ones. Calmar divides CAGR by the
                worst drawdown along the way.
              </p>
            </Panel>

            <Panel>
              <PanelHeader title="R-multiple distribution" />
              <div className="pt-4">
                <RDistributionChart data={data.rDistribution} />
              </div>
            </Panel>
          </div>
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <Panel>
            <PanelHeader title="Session breakdown" />
            {data.sessionBreakdown.length === 0 ? (
              <p className="pt-4 text-[13px] leading-relaxed text-on-surface-variant">
                No trades to attribute to a session yet.
              </p>
            ) : (
              <div className="divide-y divide-outline-variant pt-2">
                {data.sessionBreakdown.map((row) => (
                  <div
                    key={row.session}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-[13px] text-on-surface">{row.session}</p>
                      <p className="data-mono text-[12px] text-on-surface-variant">
                        {row.trades} trades · {percent(row.winRate)} WR
                      </p>
                    </div>
                    <span
                      className={cn(
                        "data-mono shrink-0 text-[13px]",
                        row.netR >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {rMultiple(row.netR)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel padded={false}>
            <div className="p-5">
              <PanelHeader
                title="Trade log"
                subtitle={
                  data.trades.length ? `Every trade the rules produced, oldest first` : "No trades"
                }
              />
            </div>
            {data.trades.length === 0 ? (
              // A strategy whose rules never all aligned is a real and useful answer, but
              // an empty table looks like a broken page. Say which of the two it is.
              <div className="px-5 pb-6 pt-1">
                <p className="text-[13px] leading-relaxed text-on-surface-variant">
                  The rules never all aligned on the same bar over this period, so there was nothing
                  to trade. That is a result rather than an error: the conditions are stricter than
                  the market offered here. Loosening one of them, widening the date range, or
                  dropping to a finer timeframe are the three things that change it.
                </p>
              </div>
            ) : (
              <div className="max-h-[420px] overflow-auto">
                <table className="w-full min-w-[620px] text-left">
                  <thead className="sticky top-0 bg-surface-container-low">
                    <tr className="border-y border-outline-variant">
                      {["Date", "Instrument", "Side", "Entry", "Exit", "R", "P&L"].map((h) => (
                        <th
                          key={h}
                          className="label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.trades.map((trade) => (
                      <tr key={trade.id} className="border-b border-outline-variant last:border-0">
                        <td className="whitespace-nowrap px-5 py-2.5 text-[12px] text-on-surface-variant">
                          {shortDate(trade.date)}
                        </td>
                        <td className="data-mono px-5 py-2.5 text-[13px] text-on-surface">
                          {trade.instrument}
                        </td>
                        <td
                          className={cn(
                            "px-5 py-2.5 text-[12px] font-semibold uppercase",
                            trade.direction === "long" ? "text-secondary" : "text-destructive",
                          )}
                        >
                          {trade.direction}
                        </td>
                        <td className="data-mono px-5 py-2.5 text-[13px] text-on-surface-variant">
                          {trade.entry}
                        </td>
                        <td className="data-mono px-5 py-2.5 text-[13px] text-on-surface-variant">
                          {trade.exit}
                        </td>
                        <td
                          className={cn(
                            "data-mono px-5 py-2.5 text-[13px]",
                            trade.rMultiple >= 0 ? "text-secondary" : "text-destructive",
                          )}
                        >
                          {rMultiple(trade.rMultiple)}
                        </td>
                        <td
                          className={cn(
                            "data-mono px-5 py-2.5 text-[13px]",
                            trade.pnl >= 0 ? "text-secondary" : "text-destructive",
                          )}
                        >
                          {currency(trade.pnl, { sign: true })}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>

        {provenanceFirst ? null : provenance}
      </div>
    </AppShell>
  );
}
