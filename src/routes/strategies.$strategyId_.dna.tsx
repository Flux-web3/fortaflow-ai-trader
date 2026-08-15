import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { NetRBarChart } from "@/components/charts";
import { dnaService } from "@/lib/services";
import { percent, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/strategies/$strategyId_/dna")({
  head: () => ({
    meta: [
      { title: "Strategy DNA — FortaFlow" },
      {
        name: "description",
        content:
          "The behavioural fingerprint of a strategy: performance, timing, market regime, risk and execution DNA computed from its backtested trades.",
      },
      { property: "og:title", content: "Strategy DNA — FortaFlow" },
      { property: "og:description", content: "What kind of strategy is this, really?" },
    ],
  }),
  component: StrategyDNAPage,
});

function heatStyle(netR: number, max: number) {
  const intensity = Math.min(1, Math.abs(netR) / (max || 1));
  return {
    backgroundColor: netR >= 0 ? "var(--color-secondary)" : "var(--color-destructive)",
    opacity: 0.12 + intensity * 0.78,
  };
}

function StrategyDNAPage() {
  const { strategyId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["strategy-dna-profile", strategyId],
    queryFn: () => dnaService.profile(strategyId),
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
          <Button asChild className="mt-6">
            <Link to="/strategies">Back to strategies</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const p = data.performance;
  const maxHour = Math.max(...data.timing.hours.map((h) => Math.abs(h.netR)), 1);
  const maxDay = Math.max(...data.timing.days.map((d) => Math.abs(d.netR)), 1);

  return (
    <AppShell title="Strategy DNA">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies/$strategyId"
          params={{ strategyId }}
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to {data.strategyName}
        </Link>

        <Panel className="border-primary/30 bg-primary/5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" />
            <span className="label-caps text-primary">Forta AI · DNA profile</span>
          </div>
          <p className="mt-3 max-w-4xl text-[14px] leading-relaxed text-on-surface-variant">
            {data.narrative}
          </p>
        </Panel>

        <section className="flex flex-col gap-4">
          <h2 className="label-caps text-on-surface-variant">Performance DNA</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard label="Win rate" value={percent(p.winRate)} />
            <MetricCard
              label="Expectancy"
              value={`${p.expectancy.toFixed(2)}R`}
              tone={p.expectancy >= 0 ? "positive" : "negative"}
            />
            <MetricCard label="Profit factor" value={p.profitFactor.toFixed(2)} tone="accent" />
            <MetricCard label="Sample" value={`${p.trades} trades`} />
          </div>
        </section>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader title="Timing DNA · Sessions" subtitle="Net R by session across the sample" />
            <div className="pt-4">
              <NetRBarChart
                data={data.timing.sessions.map((s) => ({ label: s.session, netR: s.netR }))}
              />
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-4">
              <MetricCard label="Best session" value={data.timing.bestSession} tone="accent" />
              <MetricCard
                label="Best hour"
                value={`${String(data.timing.bestHour).padStart(2, "0")}:00`}
              />
              <MetricCard label="Best day" value={data.timing.bestDay} />
              <MetricCard label="Best month" value={data.timing.bestMonth} />
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Timing DNA · Hour & weekday" subtitle="Where in the clock the edge lives (UTC)" />
            <div className="mt-4 flex flex-col gap-4">
              <div>
                <span className="label-caps text-on-surface-variant">By hour</span>
                <div className="mt-2 flex flex-wrap gap-1">
                  {data.timing.hours.map((h) => (
                    <div
                      key={h.hour}
                      title={`${String(h.hour).padStart(2, "0")}:00 · ${h.netR}R · ${h.trades} trades`}
                      className="flex h-10 w-10 items-center justify-center rounded-sm"
                      style={heatStyle(h.netR, maxHour)}
                    >
                      <span className="data-mono text-[10px] text-on-surface">
                        {String(h.hour).padStart(2, "0")}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <span className="label-caps text-on-surface-variant">By weekday</span>
                <div className="mt-2 flex flex-wrap gap-1">
                  {data.timing.days.map((d) => (
                    <div
                      key={d.day}
                      title={`${d.day} · ${d.netR}R · ${d.trades} trades`}
                      className="flex h-10 w-14 items-center justify-center rounded-sm"
                      style={heatStyle(d.netR, maxDay)}
                    >
                      <span className="data-mono text-[10px] text-on-surface">{d.day}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Market DNA" subtitle="Expectancy split across volatility and structure regimes" />
            <div className="flex flex-col gap-4 pt-5">
              {data.market.map((m) => (
                <div key={m.regime}>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <span className="min-w-0 truncate text-[13px] text-on-surface">{m.regime}</span>
                    <span
                      className={cn(
                        "data-mono shrink-0 text-[13px]",
                        m.expectancy >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {m.expectancy.toFixed(2)}R
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                    <div
                      className={cn(
                        "h-full rounded-full",
                        m.expectancy >= 0 ? "bg-secondary" : "bg-destructive",
                      )}
                      style={{ width: `${Math.min(100, Math.abs(m.expectancy) * 100)}%` }}
                    />
                  </div>
                  <p className="data-mono mt-1 text-[11px] text-on-surface-variant">
                    {m.trades} trades · {percent(m.winRate)} win rate · {rMultiple(m.netR)} net
                  </p>
                </div>
              ))}
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Risk DNA" subtitle="What a bad run looks like on this strategy" />
            <div className="divide-y divide-outline-variant pt-2">
              <StatRow label="Max drawdown (R)" value={`${data.risk.maxDrawdownR.toFixed(2)}R`} tone="negative" />
              <StatRow
                label="Max drawdown (%)"
                value={percent(data.risk.maxDrawdownPct)}
                tone="negative"
              />
              <StatRow label="Longest losing streak" value={`${data.risk.longestLosingStreak} trades`} />
              <StatRow label="Recovery" value={`${data.risk.recoveryTrades} trades`} />
              <StatRow label="Average loser" value={`${data.risk.avgLossR.toFixed(2)}R`} tone="negative" />
            </div>
          </Panel>
        </div>

        <Panel>
          <PanelHeader
            title="Execution DNA"
            subtitle="How much of the edge survives imperfect entries, fills and exits"
          />
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            {data.execution.map((e) => (
              <div
                key={e.label}
                className="rounded-lg border border-outline-variant bg-surface-container-low p-4"
              >
                <p className="text-[13px] text-on-surface">{e.label}</p>
                <p
                  className={cn(
                    "data-mono mt-2 text-[20px] leading-none",
                    e.deltaPct >= 0 ? "text-secondary" : "text-destructive",
                  )}
                >
                  {percent(e.deltaPct, { sign: true, digits: 0 })}
                </p>
                <p className="data-mono mt-2 text-[11px] text-on-surface-variant">
                  {e.expectancy.toFixed(2)}R · {e.sensitivity} sensitivity
                </p>
              </div>
            ))}
          </div>
        </Panel>
      </div>
    </AppShell>
  );
}
