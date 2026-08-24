import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Sparkles, ArrowUpRight, Plus } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { EquityCurveChart } from "@/components/charts";
import { Button } from "@/components/ui/button";
import { AccountSwitcher } from "@/components/integrations/AccountSwitcher";
import { analyticsService, alertService, journalService } from "@/lib/services";
import { currency, percent, dateTime, rMultiple } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/dashboard")({
  head: () => ({
    meta: [
      { title: "Command Center — FortaFlow" },
      {
        name: "description",
        content:
          "Live account equity, win rate, profit factor, active alerts and AI insight across your trading strategies.",
      },
      { property: "og:title", content: "Command Center — FortaFlow" },
      {
        property: "og:description",
        content: "Your trading performance and AI insight at a glance.",
      },
    ],
  }),
  component: Dashboard,
});

function Dashboard() {
  const { data, isLoading } = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => analyticsService.dashboard(),
  });
  const { data: alerts } = useQuery({
    queryKey: ["alerts", "active"],
    queryFn: () => alertService.list("active"),
  });
  const { data: journal } = useQuery({
    queryKey: ["journal"],
    queryFn: () => journalService.list(),
  });

  return (
    <AppShell
      title="Command Center"
      action={
        <Button asChild size="sm" className="hidden md:inline-flex">
          <Link to="/strategies/new">
            <Plus className="h-4 w-4" /> New strategy
          </Link>
        </Button>
      }
    >
      {/*
        Outside the loading branch below, on purpose. The switcher answers "whose
        numbers am I looking at", which is a question the trader has *while* the
        figures are still arriving — replacing it with a skeleton would blank the one
        piece of context that makes the skeleton legible. It also owns its own three
        states, so it has nothing to gain from this route's.
      */}
      <div className="mb-6 max-w-2xl">
        <AccountSwitcher />
      </div>

      {isLoading || !data ? (
        <div className="grid gap-4 md:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-lg" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard label="Account equity" value={currency(data.accountEquity)} />
            <MetricCard
              label="Net P&L (30d)"
              value={currency(data.netPnl, { sign: true })}
              tone={data.netPnl >= 0 ? "positive" : "negative"}
            />
            <MetricCard label="Win rate" value={percent(data.winRate)} tone="accent" />
            <MetricCard
              label="Profit factor"
              value={data.profitFactor.toFixed(2)}
              tone="positive"
            />
          </div>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Panel>
              <PanelHeader
                title="Equity curve"
                subtitle="Every logged trade, all strategies"
                action={
                  <span
                    className={`data-mono text-sm ${
                      data.equityChangePct >= 0 ? "text-secondary" : "text-destructive"
                    }`}
                  >
                    {percent(data.equityChangePct, { sign: true })}
                  </span>
                }
              />
              <div className="pt-4">
                {data.equityCurve.length ? (
                  <EquityCurveChart data={data.equityCurve} />
                ) : (
                  <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
                    <p className="text-[13px] text-on-surface-variant">
                      The curve starts with your first logged trade.
                    </p>
                    <Button asChild size="sm" variant="outline">
                      <Link to="/journal/new">Log a trade</Link>
                    </Button>
                  </div>
                )}
              </div>
            </Panel>

            <div className="flex flex-col gap-6">
              <Panel className="border-primary/30 bg-primary/5">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                  {/*
                    "What your record shows" and not "Forta AI insight". The headline,
                    body and metrics below are computed by insightFrom() in
                    lib/analysis — it compares the sessions in the journal and reports
                    the gap it measures, with a minimum cohort size before it will
                    claim one at all. No model is involved, and labelling arithmetic as
                    AI asks for trust the arithmetic has not earned. The coach on
                    /copilot is where a model does read these figures.
                  */}
                  <span className="label-caps text-primary">What your record shows</span>
                </div>
                <h3 className="mt-3 font-display text-base font-semibold text-on-surface">
                  {data.aiInsight.headline}
                </h3>
                <p className="mt-2 text-[13px] leading-relaxed text-on-surface-variant">
                  {data.aiInsight.body}
                </p>
                <div className="mt-4 flex gap-6">
                  {data.aiInsight.metrics.map((m) => (
                    <div key={m.label}>
                      <p className="label-caps text-on-surface-variant">{m.label}</p>
                      <p className="data-mono mt-1 text-lg text-primary">{m.value}</p>
                    </div>
                  ))}
                </div>
                <Button asChild variant="outline" size="sm" className="mt-5">
                  <Link to="/copilot">Ask the coach about this</Link>
                </Button>
              </Panel>

              <Panel>
                <PanelHeader title="Performance stats" />
                <div className="divide-y divide-outline-variant pt-2">
                  <StatRow
                    label="Average win"
                    value={currency(data.performanceStats.avgWin)}
                    tone="positive"
                  />
                  <StatRow
                    label="Average loss"
                    value={currency(data.performanceStats.avgLoss)}
                    tone="negative"
                  />
                  <StatRow label="Average R" value={rMultiple(data.avgR)} />
                  <StatRow
                    label="Max drawdown"
                    value={percent(data.maxDrawdownPct)}
                    tone="negative"
                  />
                  <StatRow
                    label="Longest win streak"
                    value={data.performanceStats.longestWinStreak}
                  />
                  <StatRow label="Total trades" value={data.performanceStats.totalTrades} />
                </div>
              </Panel>
            </div>
          </div>

          <div className="grid gap-6 xl:grid-cols-3">
            <Panel>
              <PanelHeader
                title="Top strategies"
                action={
                  <Link to="/strategies" className="text-[13px] text-primary hover:underline">
                    View all
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {data.topStrategies.map((strategy) => (
                  <li key={strategy.id}>
                    <Link
                      to="/strategies/$strategyId"
                      params={{ strategyId: strategy.id }}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 transition-colors hover:text-primary"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-on-surface">
                          {strategy.name}
                        </p>
                        <p className="text-[12px] text-on-surface-variant">
                          {strategy.trades} trades · {strategy.winRate}% win rate
                        </p>
                      </div>
                      <span
                        className={`data-mono shrink-0 text-sm ${strategy.netPnl >= 0 ? "text-secondary" : "text-destructive"}`}
                      >
                        {currency(strategy.netPnl, { sign: true })}
                      </span>
                    </Link>
                  </li>
                ))}
                {!data.topStrategies.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    Ranked once your journal has trades tagged to a strategy.
                  </li>
                ) : null}
              </ul>
            </Panel>

            <Panel>
              <PanelHeader
                title="Active alerts"
                action={
                  <Link to="/alerts" className="text-[13px] text-primary hover:underline">
                    Manage
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {(alerts ?? []).slice(0, 4).map((alert) => (
                  <li
                    key={alert.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm text-on-surface">{alert.name}</p>
                      <p className="data-mono text-[12px] text-on-surface-variant">
                        {alert.instrument} · {alert.timeframe}
                      </p>
                    </div>
                    <StatusPill status={alert.status} />
                  </li>
                ))}
                {!alerts?.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    No active alerts yet.
                  </li>
                ) : null}
              </ul>
            </Panel>

            <Panel>
              <PanelHeader
                title="Recent trades"
                action={
                  <Link to="/journal" className="text-[13px] text-primary hover:underline">
                    Open journal
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {(journal ?? []).slice(0, 4).map((entry) => (
                  <li
                    key={entry.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="data-mono truncate text-sm text-on-surface">
                        {entry.instrument}{" "}
                        <span className="uppercase text-on-surface-variant">{entry.direction}</span>
                      </p>
                      <p className="text-[12px] text-on-surface-variant">{dateTime(entry.date)}</p>
                    </div>
                    <span
                      className={`data-mono shrink-0 text-sm ${entry.pnl >= 0 ? "text-secondary" : "text-destructive"}`}
                    >
                      {rMultiple(entry.rMultiple)}
                    </span>
                  </li>
                ))}
                {!journal?.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    No trades logged yet.
                  </li>
                ) : null}
              </ul>
            </Panel>
          </div>

          <Link
            to="/analytics"
            className="flex items-center justify-between gap-3 rounded-lg border border-outline-variant bg-surface-container px-5 py-4 text-sm text-on-surface transition-colors hover:border-primary/50 hover:text-primary"
          >
            <span className="min-w-0 truncate">
              Dig into session, volatility and time-of-day performance
            </span>
            <ArrowUpRight className="h-4 w-4 shrink-0" />
          </Link>
        </div>
      )}
    </AppShell>
  );
}
