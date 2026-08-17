import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Network, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { NetRBarChart } from "@/components/charts";
import { backtestService, dnaService } from "@/lib/services";
import { percent, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StrategyDNAProfile } from "@/lib/types";

export const Route = createFileRoute("/strategies/$strategyId_/dna")({
  head: () => ({
    meta: [
      { title: "Strategy DNA — FortaFlow" },
      {
        name: "description",
        content:
          "Derived behavioural profile of a strategy: which sessions, hours and weekdays carry the edge, how it performs per market regime, its risk signature, and how much of it survives imperfect execution.",
      },
      { property: "og:title", content: "Strategy DNA — FortaFlow" },
      {
        property: "og:description",
        content: "Where the edge actually lives, measured from the strategy's own trades.",
      },
    ],
  }),
  component: StrategyDNAPage,
});

type Sensitivity = StrategyDNAProfile["execution"][number]["sensitivity"];

const sensitivityPill: Record<Sensitivity, { status: StatusTone; label: string }> = {
  low: { status: "active", label: "Low" },
  medium: { status: "warning", label: "Medium" },
  high: { status: "failed", label: "High" },
};

/** Trading weeks read Monday-first, and the engine keys weekdays Sunday-first off whatever order
 *  trades happened to arrive in — so display order is imposed here rather than inherited. */
const weekdayOrder = "Mon Tue Wed Thu Fri Sat Sun".split(" ");
const monthOrder = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** Per-trade R is sub-1R, and the shared rMultiple() helper rounds to one decimal — which erases
 *  exactly the differences this page exists to show. Accumulated net R keeps rMultiple(): it runs
 *  to tens of R, where one decimal is plenty and matches every other screen. */
const perTradeR = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}R`;

const hourLabel = (label: string) => `${label.padStart(2, "0")}:00`;

const numericCell = (value: number) =>
  cn(
    "data-mono whitespace-nowrap px-5 py-3 text-right text-[13px]",
    value >= 0 ? "text-secondary" : "text-destructive",
  );

function Th({ label, align }: { label: string; align?: string }) {
  return (
    <th className={cn("label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant", align)}>
      {label}
    </th>
  );
}

function StrategyDNAPage() {
  const { strategyId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["strategy-dna-profile", strategyId],
    queryFn: () => dnaService.profile(strategyId),
  });
  // dnaService falls back to an unrelated strategy's backtest when this strategy has never been
  // run, and the profile it returns carries no trace of that. Query the strategy's own runs so the
  // page can say whose trades it is actually describing.
  const { data: runs } = useQuery({
    queryKey: ["backtests", strategyId],
    queryFn: () => backtestService.list(strategyId),
  });

  if (isLoading) {
    return (
      <AppShell title="Strategy DNA">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Strategy DNA">
        <Panel className="py-16 text-center">
          <h2 className="font-display text-lg font-semibold text-on-surface">Strategy not found</h2>
          <p className="mt-2 text-[13px] text-on-surface-variant">
            A DNA profile is derived from a strategy's backtested trades, so there is nothing to
            profile here.
          </p>
          <Button asChild className="mt-6">
            <Link to="/strategies">Back to library</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const perf = data.performance;
  const timing = data.timing;
  const risk = data.risk;

  const ownRuns = (runs ?? []).filter((b) => b.trades.length);
  const borrowed = runs !== undefined && ownRuns.length === 0;
  // When the sample is borrowed the service takes exactly one run, hence the || 1. Until the run
  // list has loaded the count is unknown, so it is left off rather than guessed at.
  const runCount = ownRuns.length || 1;
  const sampleNote = runs
    ? `${perf.trades} trades pooled from ${runCount} backtest${runCount === 1 ? "" : "s"}`
    : `${perf.trades} trades`;

  const hours = timing.hours.map((h) => ({ label: String(h.hour), netR: h.netR }));
  const days = [...timing.days]
    .sort((a, b) => weekdayOrder.indexOf(a.day) - weekdayOrder.indexOf(b.day))
    .map((d) => ({ label: d.day, netR: d.netR }));
  const months = [...timing.months]
    .sort((a, b) => monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month))
    .map((m) => ({ label: m.month, netR: m.netR }));

  // A single-month sample has no seasonal read in it, and "best month" would be a tautology.
  const seasonal = months.length > 1;

  const bestOf: { label: string; value: string }[] = [
    { label: "Best session", value: timing.bestSession },
    { label: "Best hour", value: `${hourLabel(String(timing.bestHour))} UTC` },
    { label: "Best weekday", value: timing.bestDay },
    ...(seasonal ? [{ label: "Best month", value: timing.bestMonth }] : []),
  ];

  return (
    <AppShell title="Strategy DNA">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies/$strategyId"
          params={{ strategyId }}
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to strategy
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate font-display text-xl font-bold text-on-surface">
                {data.strategyName}
              </h2>
              <p className="data-mono mt-1 text-[12px] text-on-surface-variant">{sampleNote}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Network className="h-4 w-4 text-primary" />
              <span className="label-caps text-primary">DNA profile</span>
            </div>
          </div>
        </Panel>

        {borrowed ? (
          <div className="flex items-start gap-3 rounded-lg border border-warning/30 bg-warning/5 p-4">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div>
              <p className="text-[13px] font-semibold text-on-surface">
                This profile is not built from this strategy's trades
              </p>
              <p className="mt-1 text-[12px] leading-relaxed text-on-surface-variant">
                No backtest has been run for it yet, so the engine substituted another strategy's
                trade sample. Every number below describes that sample, not this strategy. Run a
                backtest to get a real profile.
              </p>
              <Button asChild size="sm" variant="outline" className="mt-3">
                <Link to="/backtests/new" search={{ strategyId }}>
                  Run a backtest
                </Link>
              </Button>
            </div>
          </div>
        ) : null}

        {/* avgR is deliberately absent: the engine sets it to the same value as expectancy, so
            showing both would invent a distinction that does not exist in the data. */}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard label="Trades" value={perf.trades} />
          <MetricCard label="Win rate" value={percent(perf.winRate)} tone="accent" />
          <MetricCard
            label="Expectancy"
            value={perTradeR(perf.expectancy)}
            tone={perf.expectancy >= 0 ? "positive" : "negative"}
            hint="per trade"
          />
          <MetricCard
            label="Profit factor"
            value={perf.profitFactor.toFixed(2)}
            tone={perf.profitFactor >= 1 ? "positive" : "negative"}
          />
        </div>

        <Panel className="border-primary/30 bg-primary/5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" />
            <span className="label-caps text-primary">Forta AI read</span>
          </div>
          <p className="mt-3 max-w-4xl text-[13px] leading-relaxed text-on-surface-variant">
            {data.narrative}
          </p>
        </Panel>

        <Panel>
          <PanelHeader
            title="Where the edge lives"
            subtitle="The single strongest slice of each timing dimension"
          />
          <div className="grid grid-cols-2 gap-x-6 gap-y-5 pt-5 xl:grid-cols-4">
            {bestOf.map((s) => (
              <div key={s.label}>
                <span className="label-caps text-on-surface-variant">{s.label}</span>
                <p className="data-mono mt-1.5 text-[15px] text-on-surface">{s.value}</p>
              </div>
            ))}
          </div>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Session breakdown"
              subtitle="Ranked by net R contributed to the pooled sample"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left">
              <thead className="bg-surface-container-low">
                <tr className="border-y border-outline-variant">
                  <Th label="Session" />
                  <Th label="Trades" align="text-right" />
                  <Th label="Win rate" align="text-right" />
                  <Th label="Net R" align="text-right" />
                </tr>
              </thead>
              <tbody>
                {timing.sessions.map((row) => (
                  <tr key={row.session} className="border-b border-outline-variant last:border-0">
                    <td className="px-5 py-3 text-[13px] text-on-surface">{row.session}</td>
                    <td className="data-mono px-5 py-3 text-right text-[13px] text-on-surface-variant">
                      {row.trades}
                    </td>
                    <td className="data-mono px-5 py-3 text-right text-[13px] text-on-surface-variant">
                      {percent(row.winRate)}
                    </td>
                    <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader
              title="By hour of day"
              subtitle={`Net R per UTC hour · ${hours.length} hours represented`}
            />
            <div className="pt-4">
              <NetRBarChart data={hours} formatLabel={hourLabel} />
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="By weekday" subtitle="Net R per weekday, Monday first" />
            <div className="pt-4">
              <NetRBarChart data={days} />
            </div>
          </Panel>
        </div>

        <Panel>
          <PanelHeader
            title="By month"
            subtitle={
              seasonal
                ? "Net R per calendar month of the sample"
                : "Not enough of a sample to read seasonality"
            }
          />
          <div className="pt-4">
            {seasonal ? (
              <NetRBarChart data={months} />
            ) : (
              <p className="text-[13px] leading-relaxed text-on-surface-variant">
                Every trade in this sample falls in {months[0]?.label ?? "a single month"}, so there
                is no month-to-month comparison to make. Backtest a longer period to get a seasonal
                read.
              </p>
            )}
          </div>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Market regime"
              subtitle="The same rules under each regime, best first"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left">
              <thead className="bg-surface-container-low">
                <tr className="border-y border-outline-variant">
                  <Th label="Regime" />
                  <Th label="Trades" align="text-right" />
                  <Th label="Win rate" align="text-right" />
                  <Th label="Net R" align="text-right" />
                  <Th label="Expectancy" align="text-right" />
                </tr>
              </thead>
              <tbody>
                {data.market.map((row) => (
                  <tr key={row.regime} className="border-b border-outline-variant last:border-0">
                    <td className="px-5 py-3 text-[13px] text-on-surface">{row.regime}</td>
                    <td className="data-mono px-5 py-3 text-right text-[13px] text-on-surface-variant">
                      {row.trades}
                    </td>
                    <td className="data-mono px-5 py-3 text-right text-[13px] text-on-surface-variant">
                      {percent(row.winRate)}
                    </td>
                    <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                    <td className={numericCell(row.expectancy)}>{perTradeR(row.expectancy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader title="Risk signature" subtitle="Depth and shape of the worst stretch" />
            <div className="divide-y divide-outline-variant pt-2">
              <StatRow
                label="Max drawdown (R · pooled)"
                value={rMultiple(risk.maxDrawdownR)}
                tone="negative"
              />
              <StatRow
                label="Max drawdown (% · first run)"
                value={percent(risk.maxDrawdownPct)}
                tone="negative"
              />
              <StatRow label="Longest losing streak" value={`${risk.longestLosingStreak} trades`} />
              <StatRow label="Trades to recover a trough" value={risk.recoveryTrades} />
              <StatRow label="Average loss" value={perTradeR(risk.avgLossR)} tone="negative" />
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Execution sensitivity"
              subtitle="What imperfect fills cost this edge"
            />
            <ul className="flex flex-col gap-3 pt-5">
              {data.execution.map((row) => (
                <li
                  key={row.label}
                  className={cn(
                    "rounded-lg border p-4",
                    row.sensitivity === "high"
                      ? "border-destructive/30 bg-destructive/5"
                      : row.sensitivity === "medium"
                        ? "border-warning/30 bg-warning/5"
                        : "border-outline-variant bg-surface-container-low",
                  )}
                >
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <span className="min-w-0 truncate text-[13px] text-on-surface">
                      {row.label}
                    </span>
                    <StatusPill {...sensitivityPill[row.sensitivity]} dot={false} />
                  </div>
                  <p className="data-mono mt-2 text-[12px] text-on-surface-variant">
                    {perTradeR(row.expectancy)} per trade ·{" "}
                    <span className={row.deltaPct >= 0 ? "text-secondary" : "text-destructive"}>
                      {percent(row.deltaPct, { sign: true })}
                    </span>{" "}
                    vs baseline
                  </p>
                </li>
              ))}
            </ul>
          </Panel>
        </div>

        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <p className="text-[12px] leading-relaxed text-on-surface-variant">
            <span className="label-caps mr-2 text-on-surface-variant">Disclaimer</span>
            Derived from historical simulation only. Market regimes are a modelled split of the
            sample, not observed volatility data. Past performance does not guarantee future
            results.
          </p>
        </div>
      </div>
    </AppShell>
  );
}
