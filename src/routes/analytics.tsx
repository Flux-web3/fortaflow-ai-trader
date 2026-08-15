import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { AdherenceTrendChart, MonthlyReturnsChart, VolatilityScatter } from "@/components/charts";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { MetricCard } from "@/components/ui/metric-card";
import { adherenceService, analyticsService } from "@/lib/services";
import { percent, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import type { AdherenceTrendPoint, ViolationSummary } from "@/lib/types";

export const Route = createFileRoute("/analytics")({
  head: () => ({
    meta: [
      { title: "Analytics — FortaFlow" },
      {
        name: "description",
        content:
          "Time-of-day heatmap, session performance, volatility expectancy and monthly returns across every strategy you trade.",
      },
      { property: "og:title", content: "Analytics — FortaFlow" },
      { property: "og:description", content: "Find when, where and under what conditions your edge exists." },
    ],
  }),
  component: AnalyticsPage,
});

function heatColor(pnl: number, max: number) {
  const intensity = Math.min(1, Math.abs(pnl) / max);
  const base = pnl >= 0 ? "var(--color-secondary)" : "var(--color-destructive)";
  return { backgroundColor: base, opacity: 0.12 + intensity * 0.78 };
}

function AnalyticsPage() {
  const { data, isLoading } = useQuery({ queryKey: ["analytics"], queryFn: () => analyticsService.analytics() });
  const trend = useQuery({ queryKey: ["adherence-trend"], queryFn: () => adherenceService.trend() });
  const violations = useQuery({
    queryKey: ["adherence-violations"],
    queryFn: () => adherenceService.violationSummary(),
  });
  const distribution = useQuery({
    queryKey: ["adherence-distribution"],
    queryFn: () => adherenceService.distribution(),
  });

  if (isLoading || !data) {
    return (
      <AppShell title="Analytics">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  const days = [...new Set(data.heatmap.map((c) => c.day))];
  const hours = [...new Set(data.heatmap.map((c) => c.hour))];
  const maxAbs = Math.max(...data.heatmap.map((c) => Math.abs(c.pnl)));
  const maxTrades = Math.max(...data.strategyDistribution.map((s) => s.trades));

  return (
    <AppShell title="Analytics">
      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="adherence">Adherence</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4">
      <div className="flex flex-col gap-6">
        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader title="Time-of-day heatmap" subtitle="Net P&L by weekday and hour (UTC)" />
          </div>
          <div className="overflow-x-auto px-5 pb-5">
            <div className="min-w-[620px]">
              <div
                className="grid gap-1"
                style={{ gridTemplateColumns: `56px repeat(${hours.length}, minmax(0,1fr))` }}
              >
                <span />
                {hours.map((hour) => (
                  <span key={hour} className="data-mono text-center text-[11px] text-on-surface-variant">
                    {hour}:00
                  </span>
                ))}
                {days.map((day) => (
                  <div key={day} className="contents">
                    <span className="flex items-center text-[12px] text-on-surface-variant">{day}</span>
                    {hours.map((hour) => {
                      const cell = data.heatmap.find((c) => c.day === day && c.hour === hour);
                      return (
                        <div
                          key={`${day}-${hour}`}
                          title={`${day} ${hour}:00 · ${cell?.pnl ?? 0}`}
                          className="h-9 rounded-sm"
                          style={heatColor(cell?.pnl ?? 0, maxAbs)}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader title="Session performance" subtitle="Where your expectancy actually comes from" />
            <div className="flex flex-col gap-4 pt-5">
              {data.sessionPerformance.map((row) => (
                <div key={row.session}>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <span className="min-w-0 truncate text-[13px] text-on-surface">{row.session}</span>
                    <span
                      className={cn(
                        "data-mono shrink-0 text-[13px]",
                        row.netR >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {rMultiple(row.netR)}
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                    <div
                      className={cn("h-full rounded-full", row.netR >= 0 ? "bg-secondary" : "bg-destructive")}
                      style={{ width: `${Math.min(100, (Math.abs(row.netR) / 35) * 100)}%` }}
                    />
                  </div>
                  <p className="data-mono mt-1 text-[11px] text-on-surface-variant">
                    {row.trades} trades · {percent(row.winRate)} win rate
                  </p>
                </div>
              ))}
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Strategy distribution" subtitle="Share of trades taken per strategy" />
            <div className="flex flex-col gap-4 pt-5">
              {data.strategyDistribution.map((row) => (
                <div key={row.name}>
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <span className="min-w-0 truncate text-[13px] text-on-surface">{row.name}</span>
                    <span className="data-mono shrink-0 text-[13px] text-on-surface-variant">
                      {row.trades}
                    </span>
                  </div>
                  <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${(row.trades / maxTrades) * 100}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Volatility vs expectancy" subtitle="ATR percentile against expectancy in R" />
            <div className="pt-4">
              <VolatilityScatter data={data.volatilityExpectancy} />
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="Monthly returns" subtitle="Percentage return by month" />
            <div className="pt-4">
              <MonthlyReturnsChart data={data.monthlyReturns} />
            </div>
          </Panel>
        </div>
      </div>
        </TabsContent>

        <TabsContent value="adherence" className="mt-4">
          <AdherenceTab
            trend={trend.data ?? []}
            violations={violations.data ?? []}
            distribution={distribution.data ?? []}
          />
        </TabsContent>
      </Tabs>
    </AppShell>
  );
}

function AdherenceTab({
  trend,
  violations,
  distribution,
}: {
  trend: AdherenceTrendPoint[];
  violations: ViolationSummary[];
  distribution: { bucket: string; count: number }[];
}) {
  if (!trend.length) return <Skeleton className="h-96 rounded-lg" />;

  const avg = Math.round(trend.reduce((s, t) => s + t.score, 0) / trend.length);
  const clean = trend.filter((t) => t.score >= 95).length;
  const worstViolation = violations[0];
  const maxBucket = Math.max(...distribution.map((d) => d.count), 1);
  const totalRCost = violations.reduce((s, v) => s + v.totalRCost, 0);

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Average adherence"
          value={`${avg}%`}
          tone={avg >= 90 ? "positive" : avg >= 75 ? "accent" : "negative"}
        />
        <MetricCard label="Clean trades" value={`${clean}/${trend.length}`} />
        <MetricCard
          label="Cost of violations"
          value={`${totalRCost.toFixed(2)}R`}
          tone="negative"
          hint="estimated"
        />
        <MetricCard
          label="Most common breach"
          value={worstViolation ? `${worstViolation.count}×` : "None"}
          hint={worstViolation?.type ?? "—"}
        />
      </div>

      <Panel>
        <PanelHeader title="Adherence over time" subtitle="Rule-following score per logged trade" />
        <div className="pt-4">
          <AdherenceTrendChart data={trend} />
        </div>
      </Panel>

      <div className="grid gap-6 xl:grid-cols-2">
        <Panel>
          <PanelHeader title="Score distribution" subtitle="How often you execute by the book" />
          <div className="flex flex-col gap-4 pt-5">
            {distribution.map((row) => (
              <div key={row.bucket}>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                  <span className="min-w-0 truncate text-[13px] text-on-surface">{row.bucket}</span>
                  <span className="data-mono shrink-0 text-[13px] text-on-surface-variant">
                    {row.count}
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${(row.count / maxBucket) * 100}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader title="Most common violations" subtitle="Ranked by frequency, with average R cost" />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left">
              <thead>
                <tr className="border-y border-outline-variant bg-surface-container-low">
                  {["Violation", "Category", "Count", "Avg R cost"].map((h) => (
                    <th key={h} className="label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {violations.map((v) => (
                  <tr key={v.type} className="border-b border-outline-variant last:border-0">
                    <td className="px-5 py-3 text-[13px] text-on-surface">{v.type}</td>
                    <td className="px-5 py-3 text-[12px] uppercase text-on-surface-variant">{v.category}</td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">{v.count}</td>
                    <td className="data-mono px-5 py-3 text-[13px] text-destructive">
                      {v.avgRCost.toFixed(2)}R
                    </td>
                  </tr>
                ))}
                {!violations.length ? (
                  <tr>
                    <td colSpan={4} className="px-5 py-8 text-center text-[13px] text-on-surface-variant">
                      No rule violations logged yet.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
    </div>
  );
}
