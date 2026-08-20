import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, PlayCircle, Bell, Network, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { LogicTree } from "@/components/strategy/LogicTree";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Progress } from "@/components/ui/progress";
import { strategyService, backtestService, dnaService } from "@/lib/services";
import { percent, shortDate, rMultiple } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";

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
          <h2 className="font-display text-lg font-semibold text-on-surface">Strategy not found</h2>
          <Button asChild className="mt-6">
            <Link to="/strategies">Back to library</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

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
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-display text-xl font-bold text-on-surface">{strategy.name}</h2>
                <StatusPill status={strategy.status} />
              </div>
              <p className="data-mono mt-2 text-[12px] text-on-surface-variant">
                {strategy.market} · {strategy.instruments.join(", ")} · {strategy.timeframe} ·{" "}
                {strategy.sessions.join(", ")} · v{strategy.version}
              </p>
              <p className="mt-3 max-w-2xl text-[13px] leading-relaxed text-on-surface-variant">
                {strategy.description}
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {strategy.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-outline-variant bg-surface-container-high px-2.5 py-1 text-[11px] text-on-surface-variant"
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
          <MetricCard label="Trades" value={strategy.stats.trades} />
          <MetricCard label="Win rate" value={percent(strategy.stats.winRate)} tone="accent" />
          <MetricCard label="Profit factor" value={strategy.stats.profitFactor.toFixed(2)} />
          <MetricCard
            label="Net return"
            value={percent(strategy.stats.netReturnPct, { sign: true })}
            tone={strategy.stats.netReturnPct >= 0 ? "positive" : "negative"}
          />
          <MetricCard
            label="Expectancy"
            value={rMultiple(strategy.stats.expectancyR)}
            tone={strategy.stats.expectancyR >= 0 ? "positive" : "negative"}
          />
        </div>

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
                <PanelHeader title="Entry conditions" subtitle="All conditions must resolve true" />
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
                      <p className="label-caps text-on-surface-variant">{action.kind}</p>
                      <p className="mt-1 text-sm text-on-surface">{action.label}</p>
                      <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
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
                <Panel className="border-primary/30 bg-primary/5">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-primary" />
                    <span className="label-caps text-primary">Consistency & robustness</span>
                  </div>
                  <div className="mt-5 flex flex-col gap-5">
                    <div>
                      <div className="flex items-center justify-between text-[13px]">
                        <span className="text-on-surface-variant">Consistency</span>
                        <span className="data-mono text-on-surface">
                          {dna.consistencyScore}/100
                        </span>
                      </div>
                      <Progress value={dna.consistencyScore} className="mt-2" />
                    </div>
                    <div>
                      <div className="flex items-center justify-between text-[13px]">
                        <span className="text-on-surface-variant">Robustness</span>
                        <span className="data-mono text-on-surface">{dna.robustnessScore}/100</span>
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
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.strengths.map((item) => (
                      <li key={item} className="text-[13px] leading-relaxed text-secondary">
                        + {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Best conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.bestConditions.map((item) => (
                      <li key={item} className="text-[13px] text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>

                <Panel>
                  <PanelHeader title="Weaknesses" />
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.weaknesses.map((item) => (
                      <li key={item} className="text-[13px] leading-relaxed text-destructive">
                        − {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Worst conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.worstConditions.map((item) => (
                      <li key={item} className="text-[13px] text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>
              </div>
            ) : (
              <Panel className="py-12 text-center text-[13px] text-on-surface-variant">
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
                    <span className="data-mono shrink-0 rounded-md border border-outline-variant bg-surface-container-high px-2 py-1 text-[12px] text-primary">
                      v{version.version}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-[13px] text-on-surface">
                        {version.changeSummary}
                      </p>
                      <p className="text-[12px] text-on-surface-variant">
                        {shortDate(version.createdAt)}
                      </p>
                    </div>
                    {version.winRateSnapshot ? (
                      <span className="data-mono shrink-0 text-[13px] text-on-surface-variant">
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
                    <Link
                      to="/backtests/$backtestId"
                      params={{ backtestId: backtest.id }}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 py-3 hover:text-primary"
                    >
                      <div className="min-w-0">
                        <p className="data-mono truncate text-[13px] text-on-surface">
                          {backtest.instrument} · {backtest.timeframe} · v{backtest.strategyVersion}
                        </p>
                        <p className="text-[12px] text-on-surface-variant">
                          {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                        </p>
                      </div>
                      <span className="data-mono shrink-0 text-[13px] text-on-surface">
                        PF {backtest.metrics.profitFactor.toFixed(2)}
                      </span>
                    </Link>
                  </li>
                ))}
                {!backtests?.length ? (
                  <li className="py-8 text-center text-[13px] text-on-surface-variant">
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
