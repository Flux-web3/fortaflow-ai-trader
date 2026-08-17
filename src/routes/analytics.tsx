import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard } from "@/components/ui/metric-card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AdherenceDistributionChart,
  AdherenceTrendChart,
  MonthlyReturnsChart,
  VolatilityScatter,
} from "@/components/charts";
import { adherenceService, analyticsService } from "@/lib/services";
import { percent, rMultiple, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/analytics")({
  head: () => ({
    meta: [
      { title: "Analytics — FortaFlow" },
      {
        name: "description",
        content:
          "Time-of-day heatmap, session performance, volatility expectancy, monthly returns and rule-adherence trends across every strategy you trade.",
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
  return (
    <AppShell title="Analytics">
      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="adherence">Adherence</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4">
          <OverviewTab />
        </TabsContent>

        <TabsContent value="adherence" className="mt-4">
          <AdherenceTab />
        </TabsContent>
      </Tabs>
    </AppShell>
  );
}

function OverviewTab() {
  const { data, isLoading } = useQuery({
    queryKey: ["analytics"],
    queryFn: () => analyticsService.analytics(),
  });

  if (isLoading || !data) {
    return <Skeleton className="h-96 rounded-lg" />;
  }

  const days = [...new Set(data.heatmap.map((c) => c.day))];
  const hours = [...new Set(data.heatmap.map((c) => c.hour))];
  const maxAbs = Math.max(...data.heatmap.map((c) => Math.abs(c.pnl)));
  const maxTrades = Math.max(...data.strategyDistribution.map((s) => s.trades));

  return (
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
  );
}

function AdherenceTab() {
  const { data: trend, isLoading: trendLoading } = useQuery({
    queryKey: ["adherence-trend"],
    queryFn: () => adherenceService.trend(),
  });
  const { data: violations, isLoading: violationsLoading } = useQuery({
    queryKey: ["adherence-violations"],
    queryFn: () => adherenceService.violationSummary(),
  });
  const { data: distribution, isLoading: distributionLoading } = useQuery({
    queryKey: ["adherence-distribution"],
    queryFn: () => adherenceService.distribution(),
  });

  if (trendLoading || violationsLoading || distributionLoading) {
    return <Skeleton className="h-96 rounded-lg" />;
  }

  const points = trend ?? [];
  const rows = violations ?? [];
  const buckets = distribution ?? [];

  // With no logged trades every derived number would be 0, which renders as a red "0%" and reads
  // as a catastrophic score rather than as an absence of data. Show a dash instead.
  const scored = points.length > 0;
  const avg = scored
    ? Math.round(points.reduce((total, p) => total + p.score, 0) / points.length)
    : 0;
  const worstScore = scored ? Math.min(...points.map((p) => p.score)) : 0;
  const worst = points.find((p) => p.score === worstScore);
  const violationCount = rows.reduce((total, r) => total + r.count, 0);
  const totalRCost = rows.reduce((total, r) => total + r.totalRCost, 0);
  const maxCount = Math.max(1, ...rows.map((r) => r.count));
  const bucketed = buckets.reduce((total, b) => total + b.count, 0);

  return (
    <div className="flex flex-col gap-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Average adherence"
          value={scored ? `${avg}%` : "—"}
          tone={!scored ? "neutral" : avg >= 90 ? "positive" : avg >= 75 ? "accent" : "negative"}
          hint={`${points.length} trades`}
        />
        <MetricCard
          label="Lowest scoring trade"
          value={scored ? `${worstScore}%` : "—"}
          tone={
            !scored
              ? "neutral"
              : worstScore >= 90
                ? "positive"
                : worstScore >= 75
                  ? "accent"
                  : "negative"
          }
          hint={worst ? worst.instrument : undefined}
        />
        <MetricCard label="Rule violations" value={violationCount} />
        <MetricCard
          label="Cost of deviations"
          value={rMultiple(totalRCost)}
          tone={totalRCost < 0 ? "negative" : "neutral"}
          hint="estimated"
        />
      </div>

      <Panel>
        <PanelHeader
          title="Adherence over time"
          subtitle={
            worst
              ? `Lowest was ${worstScore}% on ${worst.instrument}, ${shortDate(worst.date)}`
              : "Score per logged trade, oldest to newest"
          }
        />
        <div className="pt-4">
          {points.length ? (
            <AdherenceTrendChart data={points} />
          ) : (
            <p className="text-[13px] text-on-surface-variant">
              Log a few trades to see how your discipline trends over time.
            </p>
          )}
        </div>
      </Panel>

      <div className="grid gap-6 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Score distribution"
            subtitle="How many trades land in each adherence band"
          />
          <div className="pt-4">
            {/* distribution() always returns the same five buckets, so guard on the summed count
                rather than on buckets.length, which is never zero. */}
            {bucketed ? (
              <AdherenceDistributionChart data={buckets} />
            ) : (
              <p className="text-[13px] text-on-surface-variant">
                No scored trades yet — the bands fill in as you log them.
              </p>
            )}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Most common violations"
            subtitle="Ranked by frequency, with the average R cost each time"
          />
          <div className="flex flex-col gap-4 pt-5">
            {rows.map((row) => (
              <div key={row.type}>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                  <span className="min-w-0 truncate text-[13px] text-on-surface">{row.type}</span>
                  <span className="data-mono shrink-0 text-[13px] text-destructive">
                    {rMultiple(row.avgRCost)}
                  </span>
                </div>
                <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-container-high">
                  <div
                    className="h-full rounded-full bg-destructive"
                    style={{ width: `${(row.count / maxCount) * 100}%` }}
                  />
                </div>
                <p className="data-mono mt-1 text-[11px] text-on-surface-variant">
                  <span className="capitalize">{row.category}</span> · {row.count}× ·{" "}
                  {rMultiple(row.totalRCost)} total
                </p>
              </div>
            ))}
            {!rows.length ? (
              <p className="text-[13px] text-on-surface-variant">
                No rule violations logged yet — every journalled trade followed its plan.
              </p>
            ) : null}
          </div>
        </Panel>
      </div>
    </div>
  );
}
