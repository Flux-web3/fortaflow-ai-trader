import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, Dices, RotateCcw, ShieldAlert, Sparkles, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import {
  MonteCarloDistributionChart,
  MonteCarloFanChart,
  WorstStreakChart,
} from "@/components/charts/MonteCarloChart";
import { monteCarloService, type MonteCarloReport } from "@/lib/services/monteCarloService";
import { count, currency, dateTime, percent, ratio, rMultiple, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { MonteCarloMethod, MonteCarloReliability } from "@/lib/types";

export const Route = createFileRoute("/backtests/$backtestId_/monte-carlo")({
  head: () => ({
    meta: [
      { title: "Monte Carlo — FortaFlow" },
      {
        name: "description",
        content:
          "Resample a completed backtest's own R-multiples thousands of times to see the range of equity curves the same edge could have produced, how often it finishes down, how deep the drawdowns run and how long the losing streaks get.",
      },
      { property: "og:title", content: "Monte Carlo — FortaFlow" },
      {
        property: "og:description",
        content: "Your backtest is one draw from a distribution. This is the rest of it.",
      },
    ],
  }),
  component: MonteCarloPage,
});

/**
 * The reliability level decides how the banner and pill are dressed, because the sample size is
 * the one thing that cannot be read off the percentiles: a resample of 8 trades prints figures
 * to the same decimal places as a resample of 800.
 *
 * `panel` names a real surface rather than an alpha tint. The canvas here is near-black, so a
 * `bg-destructive/5` wash composites to roughly the canvas's own luminance and is simply not
 * visible — and because Panel merges className over its own `bg-surface-container`, the tint
 * also deleted the panel's only actual surface. The severity is carried by the border, the icon
 * and the headline, all of which survive on any background.
 */
const reliabilityStyles: Record<
  MonteCarloReliability["level"],
  { pill: StatusTone; word: string; panel: string; icon: string }
> = {
  insufficient: {
    pill: "failed",
    word: "Insufficient",
    panel: "border-destructive bg-surface-container-high",
    icon: "text-destructive",
  },
  indicative: {
    pill: "warning",
    word: "Indicative",
    panel: "border-warning bg-surface-container-high",
    icon: "text-warning",
  },
  usable: {
    pill: "active",
    word: "Usable",
    panel: "border-secondary/60 bg-surface-container-high",
    icon: "text-secondary",
  },
  solid: {
    pill: "active",
    word: "Solid",
    panel: "border-secondary/60 bg-surface-container-high",
    icon: "text-secondary",
  },
};

const methodLabel: Record<MonteCarloMethod, string> = {
  iid: "Independent draws",
  block: "Block bootstrap",
};

const methodOrder: MonteCarloMethod[] = ["iid", "block"];

/** Percentile keys are read off MonteCarloPercentiles by name, so the table cannot drift out of
 *  step with the row it labels. */
const percentileRows = [
  { key: "p5", label: "5th percentile", note: "Worst 1 in 20 paths" },
  { key: "p25", label: "25th percentile", note: "Bottom quarter" },
  { key: "p50", label: "50th percentile", note: "Median path" },
  { key: "p75", label: "75th percentile", note: "Top quarter" },
  { key: "p95", label: "95th percentile", note: "Best 1 in 20 paths" },
] as const;

const percentileColumns = [
  { label: "Percentile", align: "" },
  { label: "Final equity", align: "text-right" },
  { label: "Return", align: "text-right" },
  { label: "Max drawdown", align: "text-right" },
];

const ladderColumns = [
  { label: "Losing run", align: "" },
  { label: "At least once", align: "text-right" },
  { label: "Expected runs", align: "text-right" },
];

/**
 * Expectancy in R at two decimals. It lives in the 0.0x–0.5x range, where the shared
 * helper's one-decimal default prints +0.16R and +0.24R identically — so the option is
 * the point, not a local reimplementation of it.
 */
const expectancyR = (value: number) => rMultiple(value, { digits: 2 });

const numericCell = (value: number) =>
  cn("data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums", toneFor(value));

function MonteCarloPage() {
  const { backtestId } = Route.useParams();
  /* Block bootstrap is the default deliberately — see the note rendered beside the toggle. The
   * hook sits above the early returns so the loading and empty branches cannot reorder it. */
  const [method, setMethod] = useState<MonteCarloMethod>("block");
  const { data, isLoading, isError, refetch } = useQuery<MonteCarloReport>({
    queryKey: ["monte-carlo", backtestId],
    queryFn: () => monteCarloService.report(backtestId),
  });

  if (isLoading) {
    return (
      <AppShell title="Monte Carlo">
        <div role="status" aria-live="polite">
          <span className="sr-only">Running the simulation</span>
          <Skeleton className="h-96 rounded-lg" />
        </div>
      </AppShell>
    );
  }

  // Distinct from the "nothing to resample" branch below. That one is a real answer about
  // the backtest; this one means the request failed and the figures are simply unknown.
  if (isError) {
    return (
      <AppShell title="Monte Carlo">
        <Panel className="border-destructive py-16 text-center">
          <h2 className="type-section-title text-on-surface">Could not run the simulation</h2>
          <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
            The request for this Monte Carlo did not come back. Nothing was computed, so there are
            no partial figures here to misread.
          </p>
          <Button className="mt-6" onClick={() => void refetch()}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        </Panel>
      </AppShell>
    );
  }

  if (!data || data.state === "missing") {
    return (
      <AppShell title="Monte Carlo">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Backtest not found</h2>
          <p className="mt-2 type-value text-on-surface-variant">
            A Monte Carlo resamples the trades a completed backtest actually took, so there is
            nothing here to resample.
          </p>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  if (data.state === "empty") {
    return (
      <AppShell title="Monte Carlo">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Nothing to resample</h2>
          <p className="mx-auto mt-2 max-w-xl type-value text-on-surface-variant">
            <span className="text-on-surface">{data.strategyName}</span>{" "}
            <span className="data-mono">v{data.strategyVersion}</span> has a completed run, but not
            the inputs a Monte Carlo needs: either it took no trades, or it has no starting balance
            and risk-per-trade to size them against. Every figure on this page is built by drawing
            from realised R-multiples, so with nothing to draw from there is no distribution to show
            — not a small one, none at all.
          </p>
          <p className="mx-auto mt-3 max-w-xl type-value text-on-surface-variant">
            Re-run the backtest with a starting balance and risk per trade set, over a period and
            with entry conditions that actually fill trades. Once the run has realised trades this
            page will have something to resample.
          </p>
          <Button asChild className="mt-6">
            <Link to="/backtests/$backtestId" params={{ backtestId }}>
              Back to results
            </Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const { simulation, streaks } = data;
  const result = method === "iid" ? simulation.iid : simulation.block;
  const reliability = reliabilityStyles[simulation.reliability.level];
  /* The two observed percentiles point in OPPOSITE directions and must not be worded alike. A high
   * return percentile means the run was luckier than most resamples; a high drawdown percentile
   * means its worst fall was deeper than most of them, which is the unlucky direction. Hence the
   * separate share and the tone flag rather than one shared helper. */
  const deeperShare = 100 - result.observedDrawdownPercentile;
  const drawdownWasUnlucky = result.observedDrawdownPercentile >= 50;

  return (
    <AppShell title="Monte Carlo">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests/$backtestId"
          params={{ backtestId }}
          className="inline-flex items-center gap-2 type-value text-on-surface-variant transition-colors hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" /> Back to results
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate type-page-title text-on-surface">
                {simulation.strategyName}
              </h2>
              <p className="data-mono mt-1 type-meta text-on-surface-variant">
                v{simulation.strategyVersion} · {count(simulation.sampleTrades)} trades resampled ·{" "}
                {count(result.paths)} paths · {methodLabel[result.method]} · seed {simulation.seed}{" "}
                · run {dateTime(simulation.runAt)}
              </p>
              <p className="mt-2 type-meta text-on-surface-variant">
                The seed is derived from the backtest id, so refreshing this page returns the same
                figures rather than a fresh roll — two readings that disagree would mean the run
                changed, not the dice.
              </p>
            </div>
            <StatusPill status={reliability.pill} label={reliability.word} className="shrink-0" />
          </div>
        </Panel>

        {/*
          The sample-size disclosure sits directly under the header and is always open. Percentiles
          drawn from a handful of trades look exactly as authoritative as percentiles drawn from
          hundreds, so hiding this behind a tooltip or a collapse would let the page overstate what
          it knows.
        */}
        <Panel className={reliability.panel}>
          <div className="flex items-start gap-3">
            <ShieldAlert className={cn("mt-0.5 h-5 w-5 shrink-0", reliability.icon)} />
            <div className="min-w-0">
              <h3 className="type-section-title text-on-surface">
                {simulation.reliability.headline}
              </h3>
              <p className="mt-2 type-value text-on-surface-variant">
                {simulation.reliability.detail}
              </p>
              <p className="data-mono mt-3 type-meta text-on-surface-variant">
                {count(simulation.sampleTrades)} realised trades · {count(result.tradesPerPath)}{" "}
                trades per simulated path · {count(result.paths)} paths
              </p>
            </div>
          </div>
        </Panel>

        <Panel>
          <div className="grid gap-4 xl:grid-cols-[minmax(0,auto)_minmax(0,1fr)] xl:items-center">
            <div className="flex gap-2 overflow-x-auto">
              {methodOrder.map((id) => (
                <button
                  key={id}
                  onClick={() => setMethod(id)}
                  aria-pressed={method === id}
                  className={cn(
                    "shrink-0 rounded-full border px-3 py-1.5 type-meta transition-colors",
                    /* Selection is carried by the raised surface, the weight and the primary
                       border — not by a hue on the label. bg-primary/15 over a near-black
                       canvas barely registered as a surface, and text-primary on top of it
                       was the lowest-contrast text on the page. */
                    method === id
                      ? "border-primary bg-surface-raised font-semibold text-on-surface"
                      : "border-outline-variant bg-surface-container font-medium text-on-surface-variant hover:text-on-surface",
                  )}
                >
                  {id === "block" && method === "block"
                    ? `${methodLabel[id]} · blocks of ${simulation.block.blockLength}`
                    : methodLabel[id]}
                </button>
              ))}
            </div>
            <p className="type-meta text-on-surface-variant">
              Block bootstrap is the default because trading results are not independent — wins and
              losses cluster — and drawing contiguous runs of trades keeps that clustering, which
              makes it the less optimistic of the two.
            </p>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard
            label="Median final equity"
            value={currency(result.finalEquity.p50)}
            hint={`from ${currency(simulation.startingEquity)}`}
          />
          <MetricCard
            label="Chance of finishing down"
            value={percent(result.probabilityOfLossPct)}
            tone="negative"
            hint="of paths"
          />
          <MetricCard
            label={`Risk of −${simulation.ruinThresholdPct}%`}
            value={percent(result.probabilityOfRuinPct)}
            tone="negative"
            hint="ever touched"
          />
          <MetricCard
            label="Median max drawdown"
            value={percent(result.maxDrawdownPct.p50)}
            tone="negative"
            hint="peak to trough"
          />
        </div>

        <Panel>
          <PanelHeader
            title="Simulated equity paths"
            subtitle={`${count(result.paths)} resamples of the same ${count(simulation.sampleTrades)} trades`}
          />
          <div className="pt-5">
            <MonteCarloFanChart
              bands={result.bands}
              startingEquity={simulation.startingEquity}
              observedFinalEquity={simulation.observed.finalEquity}
            />
          </div>
          <p className="mt-4 type-meta text-on-surface-variant">
            Every path starts at {currency(simulation.startingEquity)} and compounds the drawn
            R-multiples at {percent(simulation.riskPerTradePct)} risk per trade. Each band is a
            percentile of the simulated outcomes at that trade count, not a forecast. The shaded
            areas say where the middle half and the middle 90% of resampled paths landed if the same
            trades were dealt in a different order — they do not say where this strategy will go
            next, and they contain no information the {simulation.sampleTrades} realised trades did
            not already carry. The dashed line marks break even; the run that actually happened is
            marked separately.
          </p>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Outcome percentiles"
              subtitle="Read the 5th row as the bad-luck case, not the worst case"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left">
              <thead className="bg-surface-raised">
                <tr className="border-y border-outline-variant">
                  {percentileColumns.map((c) => (
                    <th
                      key={c.label}
                      className={cn(
                        "label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant",
                        c.align,
                      )}
                    >
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {percentileRows.map((row) => (
                  <tr
                    key={row.key}
                    /* container-highest rather than -high: the thead above sits on
                       surface-raised, which resolves to the same value as container-high,
                       so a -high hover would be invisible against it. */
                    className="border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-highest"
                  >
                    <td className="px-5 py-3">
                      <p className="type-value text-on-surface">{row.label}</p>
                      <p className="mt-0.5 type-meta text-on-surface-variant">{row.note}</p>
                    </td>
                    <td className="data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums text-on-surface">
                      {currency(result.finalEquity[row.key])}
                    </td>
                    <td className={numericCell(result.finalReturnPct[row.key])}>
                      {percent(result.finalReturnPct[row.key], { sign: true })}
                    </td>
                    <td className="data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums text-destructive">
                      {percent(result.maxDrawdownPct[row.key])}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader
              title="Where the returns landed"
              subtitle="Bars are labelled by each bucket's lower edge"
            />
            <div className="pt-5">
              <MonteCarloDistributionChart data={result.returnHistogram} tone="return" />
            </div>
            <p className="mt-4 type-meta text-on-surface-variant">
              Share of paths by total return. Each bar covers the range from its own label up to the
              next one — hover for the full range and the path count behind the share. Green bars
              start at break even or above.
            </p>
          </Panel>

          <Panel>
            <PanelHeader
              title="Where the drawdowns landed"
              subtitle="Bars are labelled by each bucket's lower edge"
            />
            <div className="pt-5">
              <MonteCarloDistributionChart data={result.drawdownHistogram} tone="drawdown" />
            </div>
            <p className="mt-4 type-meta text-on-surface-variant">
              Share of paths by worst peak-to-trough fall, as a positive magnitude. Each bar covers
              the range from its own label up to the next one; hover for the full range and the path
              count.
            </p>
          </Panel>
        </div>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader
              title="Risk of ruin ladder"
              subtitle={`Counted across ${count(result.paths)} paths`}
            />
            <div className="mt-4 divide-y divide-outline-variant">
              {result.ruinLadder.map((level) => (
                <StatRow
                  key={level.lossPct}
                  label={`Falls ${level.lossPct}% below start`}
                  value={percent(level.probabilityPct)}
                  tone="negative"
                />
              ))}
            </div>
            <p className="mt-4 type-meta text-on-surface-variant">
              A path counts at a level if its equity ever touched that loss at any point in the
              sequence, not only if it finished there. A run that fell{" "}
              {percent(simulation.ruinThresholdPct, { digits: 0 })} and recovered still counts,
              because in a real account that is where the position sizing or the broker would have
              intervened.
            </p>
          </Panel>

          <Panel>
            <PanelHeader
              title="Where the real run sits"
              subtitle="The backtest is one draw from the cloud above"
            />
            <div className="mt-5 flex flex-col gap-5">
              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <SectionLabel>Return percentile</SectionLabel>
                  <span className="data-mono type-value text-on-surface">
                    {percent(result.observedReturnPercentile, { digits: 0 })}
                  </span>
                </div>
                <Progress value={result.observedReturnPercentile} className="mt-2.5" />
                <p className="mt-2 type-meta text-on-surface-variant">
                  The realised return of {percent(simulation.observed.netReturnPct, { sign: true })}{" "}
                  beat {percent(result.observedReturnPercentile, { digits: 0 })} of the resampled
                  paths. A high percentile means the order the trades arrived in flattered the
                  result, not that the edge is stronger than the median suggests.
                </p>
              </div>

              <div>
                <div className="flex items-baseline justify-between gap-3">
                  <SectionLabel>Drawdown percentile</SectionLabel>
                  <span
                    className={cn(
                      "data-mono type-value",
                      drawdownWasUnlucky ? "text-destructive" : "text-on-surface",
                    )}
                  >
                    {percent(result.observedDrawdownPercentile, { digits: 0 })}
                  </span>
                </div>
                {/* Toned destructive only when the percentile is high, because for drawdowns a high
                    percentile is the bad direction — the opposite of the return bar above it. Only
                    the indicator is overridden; Progress's own neutral track is what the fill reads
                    against, and replacing it with a destructive alpha wash removed that contrast.
                    The figure above states the percentile in words, so nothing rests on the hue. */}
                <Progress
                  value={result.observedDrawdownPercentile}
                  className={cn("mt-2.5", drawdownWasUnlucky && "[&>div]:bg-destructive")}
                />
                <p className="mt-2 type-meta text-on-surface-variant">
                  The realised worst fall of {percent(simulation.observed.maxDrawdownPct)} was
                  deeper than {percent(result.observedDrawdownPercentile, { digits: 0 })} of the
                  resampled paths
                  {drawdownWasUnlucky
                    ? `, and only ${percent(deeperShare, { digits: 0 })} of them fell further. This ordering of the trades was the punishing one.`
                    : `, and ${percent(deeperShare, { digits: 0 })} of them fell further. This ordering of the trades was an easy one, and the median resample drew down more than the backtest reports.`}
                </p>
              </div>

              <div className="border-t border-outline-variant pt-2">
                <StatRow
                  label="Realised final equity"
                  value={currency(simulation.observed.finalEquity)}
                />
                <StatRow
                  label="Median simulated final equity"
                  value={currency(result.finalEquity.p50)}
                />
                <StatRow
                  label="Realised expectancy per trade"
                  value={expectancyR(simulation.observed.expectancyR)}
                  tone={simulation.observed.expectancyR >= 0 ? "positive" : "negative"}
                />
                <StatRow
                  label="Realised max drawdown"
                  value={percent(simulation.observed.maxDrawdownPct)}
                  tone="negative"
                />
                <StatRow
                  label="Median simulated max drawdown"
                  value={percent(result.maxDrawdownPct.p50)}
                  tone="negative"
                />
              </div>
            </div>
          </Panel>
        </div>

        <div className="flex flex-col gap-6">
          <Panel>
            <PanelHeader
              title="Losing streaks"
              subtitle={`Run-length maths over ${count(streaks.trades)} trades`}
            />
            <p className="mt-4 type-value text-on-surface-variant">
              At the observed loss rate of {percent(streaks.lossRate * 100)} — a{" "}
              {percent(streaks.winRatePct)} win rate over {count(streaks.trades)} trades — this is
              how long a run of consecutive losses tends to get. The point is to separate a streak
              that means the edge has stopped working from one the same edge produces routinely.
            </p>
            {/* Only worth a line when there are any: a breakeven trade is counted in the trade
                total but not in the loss rate, which otherwise looks like an arithmetic slip. */}
            {streaks.breakevenTrades > 0 ? (
              <p className="mt-3 type-meta text-on-surface-variant">
                {count(streaks.breakevenTrades)} of those trades closed at breakeven. A breakeven
                trade ends a losing run without being one, so it counts toward the{" "}
                {count(streaks.trades)} trades but not toward the loss rate.
              </p>
            ) : null}
          </Panel>

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="Observed worst streak"
              value={count(streaks.observedWorstStreak)}
              hint="in a row"
            />
            <MetricCard
              label="Expected worst streak"
              value={ratio(streaks.expectedWorstStreak, { digits: 1 })}
              hint="average repeat"
            />
            <MetricCard
              label="Median worst streak"
              value={count(streaks.medianWorstStreak)}
              hint="half the time"
            />
            {/* Was tone="accent", which MetricCard renders as text-primary. A probability is
                not P&L and does not need a hue; the surrounding cards carry the same weight. */}
            <MetricCard
              label="Chance of that run or longer"
              value={percent(streaks.observedStreakProbabilityPct)}
              hint="by chance"
            />
          </div>

          <Panel>
            <PanelHeader
              title="Distribution of the worst losing run"
              subtitle={`The highlighted bar is the ${streaks.observedWorstStreak}-loss run this backtest actually had`}
            />
            <div className="pt-5">
              <WorstStreakChart
                data={streaks.worstStreakDistribution}
                observed={streaks.observedWorstStreak}
              />
            </div>
            <p className="mt-4 type-meta text-on-surface-variant">
              Each bar is the probability that the worst losing run over {streaks.trades} trades is
              exactly that long. A streak sitting in the fat part of this distribution is what the
              win rate produces on its own, with no change in the edge required to explain it.
            </p>
          </Panel>

          <Panel padded={false}>
            <div className="p-5">
              <PanelHeader
                title="Streak ladder"
                subtitle="How likely each run length is to show up at all"
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[520px] text-left">
                <thead className="bg-surface-raised">
                  <tr className="border-y border-outline-variant">
                    {ladderColumns.map((c) => (
                      <th
                        key={c.label}
                        className={cn(
                          "label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant",
                          c.align,
                        )}
                      >
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {streaks.ladder.map((row) => (
                    <tr
                      key={row.length}
                      /* -highest rather than -high: the thead's bg-surface-raised is an alias of
                         -high, so if the observed run is the shortest one in the ladder the
                         highlighted row would sit at exactly the header's luminance. */
                      className={cn(
                        "border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-highest",
                        row.length === streaks.observedWorstStreak &&
                          "bg-surface-container-highest font-semibold",
                      )}
                    >
                      <td className="px-5 py-3 type-value text-on-surface">
                        {row.length} {row.length === 1 ? "loss" : "losses"} in a row
                        {row.length === streaks.observedWorstStreak ? (
                          <span className="ml-2 type-meta text-warning">observed</span>
                        ) : null}
                      </td>
                      <td className="data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums text-on-surface">
                        {percent(row.atLeastOncePct)}
                      </td>
                      <td className="data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums text-on-surface-variant">
                        {ratio(row.expectedRuns)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>

          <Panel className="border-primary/40 bg-surface-container-high">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-on-surface-variant" />
              {/*
                Not "AI read". The verdict compares the observed worst streak against the
                distribution in the chart above and states which side of it the run falls on —
                a sentence assembled from the same arithmetic the reader can already see, so
                calling it AI would overstate where it came from.

                The emphasis is a surface step plus a primary border, not a bg-primary/5 wash:
                an alpha tint on a near-black canvas is barely a surface at all, and passing
                it to Panel in className out-merged Panel's own bg-surface-container.
              */}
              <span className="label-caps text-on-surface-variant">What the streak maths says</span>
            </div>
            <p className="mt-3 type-value text-on-surface-variant">{streaks.verdict}</p>
          </Panel>

          <div className="rounded-lg border border-warning/50 bg-surface-container-high p-4">
            <div className="flex items-start gap-3">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
              <p className="type-meta text-on-surface-variant">
                <span className="label-caps mr-2 text-warning">Limitation</span>
                Every figure in this streak section assumes each trade is independent of the last,
                at a flat {percent(streaks.lossRate * 100)} chance of losing. Real trades are not
                independent — losses cluster in the conditions that caused them — so genuine streaks
                run longer than this maths implies. The block bootstrap option above exists
                precisely because that assumption is imperfect: it keeps the clustering the sample
                contains instead of assuming it away.
              </p>
            </div>
          </div>
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel className="border-primary/40 bg-surface-container-high">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-on-surface-variant" />
              {/*
                Not "AI read" either. The summary states the median, the loss probability and the
                ruin probability from the same result object the panels above render — arithmetic
                put into a sentence, not a model's opinion of the numbers.
              */}
              <span className="label-caps text-on-surface-variant">What the simulation showed</span>
            </div>
            <p className="mt-3 type-value text-on-surface-variant">{simulation.summary}</p>
          </Panel>

          <Panel>
            <div className="flex items-center gap-2">
              <Dices className="h-4 w-4 shrink-0 text-on-surface-variant" />
              <SectionLabel>Where the two methods differ</SectionLabel>
            </div>
            <p className="mt-3 type-value text-on-surface-variant">{simulation.sequenceNote}</p>
          </Panel>
        </div>

        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <p className="type-meta text-on-surface-variant">
            <span className="label-caps mr-2 text-on-surface-variant">Disclaimer</span>
            {simulation.disclaimer}
          </p>
        </div>
      </div>
    </AppShell>
  );
}
