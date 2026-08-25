import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, PlayCircle, Bell, Network, Sparkles, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import type { MetricTone } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { LogicTree } from "@/components/strategy/LogicTree";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Progress } from "@/components/ui/progress";
import { strategyService, backtestService, dnaService } from "@/lib/services";
import { count, percent, ratio, shortDate, rMultiple, toneFor } from "@/lib/format";
import { phraseActionKind } from "@/lib/strategy";
import { Skeleton } from "@/components/ui/skeleton";

/*
 * `actionKindLabel` used to live here. It is now `phraseActionKind` in
 * `src/lib/strategy/ruleLanguage.ts`, beside the operator and join wording, because all
 * three answer the same question — how a stored token is said to a trader — and a route
 * file is the wrong owner for domain vocabulary that more than one screen needs.
 */

/**
 * Below this many trades the tiles above describe a sample rather than a strategy.
 *
 * 30 is the floor `src/lib/backtest/summary.ts` and every backtest route already use for
 * the same judgement, so this page and the runs it links to agree.
 */
const MEANINGFUL_SAMPLE = 30;

/**
 * `toneFor` for a `MetricCard`, whose `tone` prop is an enum rather than a class name.
 *
 * The branching is deliberately identical to `toneFor`'s — strictly greater, strictly less,
 * and flat falls through to neutral. The `>= 0` this replaces painted a flat 0.00 green,
 * claiming a gain from a figure that is neither: an expectancy of exactly zero is a
 * break-even strategy, and green is a wrong answer rather than a rounding of one.
 */
const metricTone = (value: number): MetricTone =>
  value > 0 ? "positive" : value < 0 ? "negative" : "neutral";

export const Route = createFileRoute("/strategies/$strategyId")({
  head: () => ({
    meta: [
      { title: "Strategy detail — FortaFlow" },
      {
        name: "description",
        content:
          "Full structured logic, risk rules, version history, backtests and AI strategy DNA for a single trading strategy.",
      },
      { property: "og:title", content: "Strategy detail — FortaFlow" },
      { property: "og:description", content: "Structured logic, risk rules and strategy DNA." },
    ],
  }),
  component: StrategyDetail,
});

function StrategyDetail() {
  const { strategyId } = Route.useParams();
  const { data: strategy, isLoading } = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
  });
  const { data: dna } = useQuery({
    queryKey: ["strategy-dna", strategyId],
    queryFn: () => dnaService.summary(strategyId),
  });
  const { data: backtests } = useQuery({
    queryKey: ["backtests", strategyId],
    queryFn: () => backtestService.list(strategyId),
  });

  if (isLoading) {
    return (
      <AppShell title="Strategy">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!strategy) {
    return (
      <AppShell title="Strategy">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Strategy not found</h2>
          <Button asChild className="mt-6">
            <Link to="/strategies">Back to library</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  /*
   * With no trades, every derived figure is a division by zero dressed up as a result: a
   * win rate of 0.0% and a profit factor of 0.00 both read as "this strategy loses", when
   * what is true is that it has not been run. An em dash says that and nothing more.
   */
  const hasTrades = strategy.stats.trades > 0;

  return (
    <AppShell
      title={strategy.name}
      action={
        <Button asChild size="sm" className="hidden md:inline-flex">
          <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
            <PlayCircle className="h-4 w-4" /> Backtest
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies"
          className="inline-flex items-center gap-2 type-value text-on-surface-variant hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="type-page-title text-on-surface">{strategy.name}</h2>
                <StatusPill status={strategy.status} />
              </div>
              <p className="data-mono mt-2 type-meta text-on-surface-variant">
                {strategy.market} · {strategy.instruments.join(", ")} · {strategy.timeframe} ·{" "}
                {strategy.sessions.join(", ")} · v{strategy.version}
              </p>
              <p className="mt-3 max-w-2xl type-value text-on-surface-variant">
                {strategy.description}
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {strategy.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-outline-variant bg-surface-container-high px-2.5 py-1 type-meta text-on-surface-variant"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
            </div>
            <div className="hidden shrink-0 flex-col gap-2 md:flex">
              <Button asChild variant="outline" size="sm">
                <Link to="/alerts/new" search={{ strategyId: strategy.id }}>
                  <Bell className="h-4 w-4" /> Create alert
                </Link>
              </Button>
            </div>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
          <MetricCard label="Trades" value={count(strategy.stats.trades)} />
          <MetricCard label="Win rate" value={hasTrades ? percent(strategy.stats.winRate) : "—"} />
          <MetricCard
            label="Profit factor"
            value={hasTrades ? ratio(strategy.stats.profitFactor) : "—"}
          />
          <MetricCard
            label="Net return"
            value={hasTrades ? percent(strategy.stats.netReturnPct, { sign: true }) : "—"}
            tone={hasTrades ? metricTone(strategy.stats.netReturnPct) : "neutral"}
          />
          {/*
            Two decimals, not the shared helper's one-decimal default. Expectancy in R is
            an average and lives in the 0.0x–0.5x band, where one decimal prints +0.16R and
            +0.24R as the same "+0.2R" — collapsing the exact difference the figure is read
            for. `src/lib/format.ts` names this call site as the one still unaligned with
            the backtest pages; it is aligned now.
          */}
          <MetricCard
            label="Expectancy"
            value={hasTrades ? rMultiple(strategy.stats.expectancyR, { digits: 2 }) : "—"}
            tone={hasTrades ? metricTone(strategy.stats.expectancyR) : "neutral"}
          />
        </div>

        {/*
          The five tiles above are arithmetic on `stats.trades` results and say nothing
          about how many that is. Stated here rather than left to the reader, because a
          profit factor over nine trades and one over four hundred render identically. The
          icon is decorative — the sentence carries it, so this survives greyscale.
        */}
        {hasTrades && strategy.stats.trades < MEANINGFUL_SAMPLE ? (
          <div className="flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">
                {count(strategy.stats.trades)} {strategy.stats.trades === 1 ? "trade" : "trades"} is
                too small a sample to judge these figures on.
              </span>{" "}
              Around {MEANINGFUL_SAMPLE} trades is where they start to describe the rules rather
              than the sample. Backtest a longer period or a second instrument before changing how
              you trade.
            </p>
          </div>
        ) : null}

        <Tabs defaultValue="logic">
          <TabsList>
            <TabsTrigger value="logic">Logic</TabsTrigger>
            <TabsTrigger value="risk">Risk</TabsTrigger>
            <TabsTrigger value="dna">Strategy DNA</TabsTrigger>
            <TabsTrigger value="history">Versions</TabsTrigger>
            <TabsTrigger value="backtests">Backtests</TabsTrigger>
          </TabsList>

          <TabsContent value="logic" className="mt-4">
            <div className="grid gap-6 xl:grid-cols-2">
              <Panel>
                <PanelHeader
                  title="Entry conditions"
                  subtitle="Every condition has to hold at the same time"
                />
                <LogicTree
                  className="pt-5"
                  conditions={strategy.entryConditions}
                  outcome={{
                    label: "Action",
                    value:
                      strategy.actions.find((a) => a.kind === "entry")?.detail ?? "Enter position",
                  }}
                />
              </Panel>
              <Panel>
                <PanelHeader
                  title="Exit conditions"
                  subtitle="First condition met closes the position"
                />
                <LogicTree className="pt-5" conditions={strategy.exitConditions} />
              </Panel>
            </div>
          </TabsContent>

          <TabsContent value="risk" className="mt-4">
            <div className="grid gap-6 xl:grid-cols-2">
              <Panel>
                <PanelHeader title="Risk rules" />
                <div className="divide-y divide-outline-variant pt-2">
                  <StatRow label="Risk per trade" value={percent(strategy.risk.riskPerTradePct)} />
                  <StatRow
                    label="Max concurrent positions"
                    value={strategy.risk.maxConcurrentPositions}
                  />
                  <StatRow
                    label="Max daily loss"
                    value={percent(strategy.risk.maxDailyLossPct)}
                    tone="negative"
                  />
                  <StatRow label="Stop loss" value={strategy.risk.stopLoss} />
                  <StatRow label="Take profit" value={strategy.risk.takeProfit} />
                  <StatRow label="Position sizing" value={strategy.risk.positionSizing} />
                </div>
              </Panel>
              <Panel>
                <PanelHeader title="Actions" />
                <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                  {strategy.actions.map((action) => (
                    <li key={action.id} className="py-3">
                      <p className="label-caps text-on-surface-variant">
                        {phraseActionKind(action.kind)}
                      </p>
                      <p className="mt-1 type-value text-on-surface">{action.label}</p>
                      <p className="data-mono mt-1 type-meta text-on-surface-variant">
                        {action.detail}
                      </p>
                    </li>
                  ))}
                </ul>
              </Panel>
            </div>
          </TabsContent>

          <TabsContent value="dna" className="mt-4">
            {dna ? (
              <div className="grid gap-6 xl:grid-cols-3">
                {/*
                  `bg-primary/5` here was worse than subtle, it was absent: Panel merges
                  its className with twMerge, so a bg-* in the override deletes
                  bg-surface-container outright and left a 5% violet wash where the panel
                  body should be. The emphasis is a surface step now, not a hue — one rung
                  up the ramp separates this summary from its plain siblings in both
                  schemes, and a violet outline around a whole panel would be the one
                  decorative glow on an otherwise flat page.
                */}
                <Panel className="bg-surface-container-high">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-on-surface-variant" />
                    <span className="label-caps text-on-surface-variant">
                      Consistency &amp; robustness
                    </span>
                  </div>
                  <div className="mt-5 flex flex-col gap-5">
                    <div>
                      <div className="flex items-center justify-between type-value">
                        <span className="text-on-surface-variant">Consistency</span>
                        <span className="data-mono tabular-nums text-on-surface">
                          {dna.consistencyScore}/100
                        </span>
                      </div>
                      <Progress value={dna.consistencyScore} className="mt-2" />
                    </div>
                    <div>
                      <div className="flex items-center justify-between type-value">
                        <span className="text-on-surface-variant">Robustness</span>
                        <span className="data-mono tabular-nums text-on-surface">
                          {dna.robustnessScore}/100
                        </span>
                      </div>
                      <Progress value={dna.robustnessScore} className="mt-2" />
                    </div>
                    <div className="divide-y divide-outline-variant">
                      <StatRow label="Best session" value={dna.bestSession} />
                      <StatRow label="Best timeframe" value={dna.bestTimeframe} />
                      <StatRow label="Volatility fit" value={dna.volatilityFit} />
                      <StatRow label="Trade frequency" value={dna.tradeFrequency} />
                    </div>
                    {/* The summary above is a qualitative profile. The full page derives its
                        numbers from the strategy's own backtested trades. */}
                    <Button asChild variant="outline" size="sm" className="w-full">
                      <Link to="/strategies/$strategyId/dna" params={{ strategyId: strategy.id }}>
                        <Network className="h-4 w-4" /> Full DNA profile
                      </Link>
                    </Button>
                  </div>
                </Panel>

                <Panel>
                  <PanelHeader title="Strengths" />
                  {/*
                    The marker carries the sign, the sentence stays readable. A whole
                    paragraph of mint was the app's profit colour spent on a qualitative
                    note — and three lines of saturated green next to three of red is
                    harder to read than either, which is the opposite of what a summary
                    is for. The panel heading is what names the polarity, so the glyph is
                    decoration on top of it.
                  */}
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.strengths.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-success" aria-hidden>
                          +
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Best conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.bestConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>

                <Panel>
                  <PanelHeader title="Weaknesses" />
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.weaknesses.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-destructive" aria-hidden>
                          −
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Worst conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.worstConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>
              </div>
            ) : (
              <Panel className="py-12 text-center type-value text-on-surface-variant">
                Strategy DNA is generated after the first completed backtest.
              </Panel>
            )}
          </TabsContent>

          <TabsContent value="history" className="mt-4">
            <Panel>
              <PanelHeader
                title="Version history"
                subtitle="Definitions are versioned, never overwritten"
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                {[...strategy.versions].reverse().map((version) => (
                  <li
                    key={version.version}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 py-3"
                  >
                    <span className="data-mono shrink-0 rounded-md border border-outline-variant bg-surface-container-high px-2 py-1 type-meta text-on-surface">
                      v{version.version}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate type-value text-on-surface">{version.changeSummary}</p>
                      <p className="type-meta text-on-surface-variant">
                        {shortDate(version.createdAt)}
                      </p>
                    </div>
                    {version.winRateSnapshot ? (
                      <span className="data-mono type-value shrink-0 tabular-nums text-on-surface-variant">
                        {percent(version.winRateSnapshot)} WR
                      </span>
                    ) : (
                      <span />
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          </TabsContent>

          <TabsContent value="backtests" className="mt-4">
            <Panel>
              <PanelHeader
                title="Backtests"
                action={
                  <Button asChild size="sm" variant="outline">
                    <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                      Run new
                    </Link>
                  </Button>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                {(backtests ?? []).map((backtest) => (
                  <li key={backtest.id}>
                    {/* Hover lifts the row rather than turning every word in it violet.
                        The negative margin cancels the padding, so the highlight has a
                        gutter to sit in without shifting a single character. */}
                    <Link
                      to="/backtests/$backtestId"
                      params={{ backtestId: backtest.id }}
                      className="-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-3 transition-colors hover:bg-surface-container-high"
                    >
                      <div className="min-w-0">
                        <p className="data-mono truncate type-value text-on-surface">
                          {backtest.instrument} · {backtest.timeframe} · v{backtest.strategyVersion}
                        </p>
                        <p className="type-meta text-on-surface-variant">
                          {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                        </p>
                      </div>
                      <span className="data-mono type-value shrink-0 tabular-nums text-on-surface">
                        PF {backtest.metrics.profitFactor.toFixed(2)}
                      </span>
                    </Link>
                  </li>
                ))}
                {!backtests?.length ? (
                  <li className="py-8 text-center type-value text-on-surface-variant">
                    No backtests yet for this strategy.
                  </li>
                ) : null}
              </ul>
            </Panel>
          </TabsContent>
        </Tabs>
      </div>
    </AppShell>
  );
}
