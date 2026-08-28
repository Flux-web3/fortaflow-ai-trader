import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { RotateCcw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  AdherenceDistributionChart,
  AdherenceTrendChart,
  MonthlyReturnsChart,
  VolatilityScatter,
} from "@/components/charts";
import { adherenceService, analyticsService } from "@/lib/services";
import { currency, percent, rMultiple, shortDate } from "@/lib/format";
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
      {
        property: "og:description",
        content: "Find when, where and under what conditions your edge exists.",
      },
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

/**
 * What a panel says when its own request failed, in place of its empty state.
 *
 * Every empty state on this page is a claim about the journal — "log a few trades", "no
 * scored trades yet", "every journalled trade followed its plan" — and a failed fetch
 * produces exactly the same empty arrays that an empty journal does. So a trader with
 * hundreds of logged trades was being told they had logged none, and in the violations
 * panel was being certified as having followed every plan by a request that never
 * arrived. Per panel rather than per page because each panel has its own query, and one
 * of them failing does not make the other two wrong.
 */
function PanelFetchError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-3">
      <p className="type-value text-on-surface-variant">
        {what} did not come back. Nothing in your journal has changed — this is the page failing to
        fetch it.
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        <RotateCcw className="h-4 w-4" /> Try again
      </Button>
    </div>
  );
}

function OverviewTab() {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["analytics"],
    queryFn: () => analyticsService.analytics(),
  });

  if (isLoading) {
    return <Skeleton className="h-96 rounded-lg" />;
  }

  // The guard used to be `isLoading || !data`, which leaves a failed request rendering a
  // skeleton for as long as the trader is willing to wait for it. A skeleton is a promise
  // that something is on its way, and after the query has already given up nothing is.
  if (isError || !data) {
    return (
      <Panel className="border-destructive py-16 text-center">
        <h2 className="type-section-title text-on-surface">Could not load your analytics</h2>
        <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
          The request for your session, volatility and monthly figures did not come back. Your
          journal is unaffected — this is the page failing to fetch it.
        </p>
        <Button className="mt-6" onClick={() => void refetch()}>
          <RotateCcw className="h-4 w-4" /> Try again
        </Button>
      </Panel>
    );
  }

  const days = [...new Set(data.heatmap.map((c) => c.day))];
  const hours = [...new Set(data.heatmap.map((c) => c.hour))];
  // Every one of these is a divisor or an opacity scale, and each list is empty
  // until the journal has trades in it. Math.max() of nothing is -Infinity, which
  // would render as a NaN width or a transparent cell rather than as "no data",
  // so the floor of 1 keeps the arithmetic finite and the empty states below do
  // the actual explaining.
  const maxAbs = Math.max(1, ...data.heatmap.map((c) => Math.abs(c.pnl)));
  const maxTrades = Math.max(1, ...data.strategyDistribution.map((s) => s.trades));
  const maxSessionR = Math.max(1, ...data.sessionPerformance.map((s) => Math.abs(s.netR)));

  return (
    <div className="flex flex-col gap-6">
      <Panel padded={false}>
        <div className="p-5">
          <PanelHeader title="Time-of-day heatmap" subtitle="Net P&L by weekday and hour (UTC)" />
        </div>
        {data.heatmap.length ? (
          <div className="overflow-x-auto px-5 pb-5">
            <div className="min-w-[620px]">
              <div
                className="grid gap-1"
                style={{ gridTemplateColumns: `56px repeat(${hours.length}, minmax(0,1fr))` }}
              >
                <span />
                {hours.map((hour) => (
                  <span
                    key={hour}
                    className="data-mono text-center text-[11px] text-on-surface-variant"
                  >
                    {hour}:00
                  </span>
                ))}
                {days.map((day) => (
                  <div key={day} className="contents">
                    <span className="flex items-center text-[12px] text-on-surface-variant">
                      {day}
                    </span>
                    {hours.map((hour) => {
                      const cell = data.heatmap.find((c) => c.day === day && c.hour === hour);
                      // Only hours that actually have trades are in the data, so a
                      // gap in the grid is an hour never traded — drawn as an empty
                      // outline rather than as a break-even result.
                      return cell ? (
                        <div
                          key={`${day}-${hour}`}
                          title={`${day} ${hour}:00 · ${currency(cell.pnl, { sign: true })}`}
                          className="h-9 rounded-sm"
                          style={heatColor(cell.pnl, maxAbs)}
                        />
                      ) : (
                        <div
                          key={`${day}-${hour}`}
                          title={`${day} ${hour}:00 · no trades`}
                          className="h-9 rounded-sm border border-outline-variant/50"
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <p className="px-5 pb-6 text-[13px] text-on-surface-variant">
            Fills in as you log trades — each cell is one weekday and hour you traded.
          </p>
        )}
      </Panel>

      <div className="grid gap-6 xl:grid-cols-2">
        <Panel>
          <PanelHeader
            title="Session performance"
            subtitle="Where your expectancy actually comes from"
          />
          <div className="flex flex-col gap-4 pt-5">
            {data.sessionPerformance.map((row) => (
              <div key={row.session}>
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                  <span className="min-w-0 truncate text-[13px] text-on-surface">
                    {row.session}
                  </span>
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
                  {/* Bars are relative to the biggest session in this account, so the
                      widest one always fills the track. A fixed 35R ceiling made every
                      bar a sliver for anyone trading smaller than the old sample data. */}
                  <div
                    className={cn(
                      "h-full rounded-full",
                      row.netR >= 0 ? "bg-secondary" : "bg-destructive",
                    )}
                    style={{ width: `${(Math.abs(row.netR) / maxSessionR) * 100}%` }}
                  />
                </div>
                <p className="data-mono mt-1 text-[11px] text-on-surface-variant">
                  {row.trades} trades · {percent(row.winRate)} win rate
                </p>
              </div>
            ))}
            {!data.sessionPerformance.length ? (
              <p className="text-[13px] text-on-surface-variant">
                No trades logged yet, so there is no session to compare.
              </p>
            ) : null}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Strategy distribution"
            subtitle="Share of trades taken per strategy"
          />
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
            {!data.strategyDistribution.length ? (
              <p className="text-[13px] text-on-surface-variant">
                Log trades against a strategy and the split appears here.
              </p>
            ) : null}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Volatility vs expectancy"
            subtitle="Expectancy in R by realised-move percentile"
          />
          <div className="pt-4">
            {data.volatilityExpectancy.length ? (
              <VolatilityScatter data={data.volatilityExpectancy} />
            ) : (
              // Deliberately says what the bucketing needs rather than "no data":
              // the panel stays empty until there are enough trades to split into
              // five quintiles of three, which is not obvious from an empty chart.
              <p className="text-[13px] text-on-surface-variant">
                Needs at least 15 logged trades — they are split into five bands by how far price
                actually moved, and a band needs three trades to mean anything.
              </p>
            )}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Monthly returns"
            subtitle={
              data.startingEquitySet
                ? "Percentage return by month"
                : "Needs a starting balance to measure against"
            }
          />
          <div className="pt-4">
            {/*
              The one figure on this page that divides by the trader's starting balance.
              `returnPct` is `sum(pnl) / startingEquity * 100` (analysis/index.ts:1240), and
              with `startingEquitySet === false` that denominator is the 10000 column default
              from migrations/0004:35 — a number nobody chose. So the bars would have real
              heights derived from a fictional base: the same $400 month prints as +4.0% on
              the placeholder and +0.4% once a $100,000 balance is set.

              Suppressed rather than captioned, unlike the dashboard's equity curve. That
              chart's shape is the trader's own P&L sequence and only its axis labels are
              wrong, so it survives with a caption. Here the percentage IS the chart — every
              bar height, the axis and the sign colouring are all the ratio — so there is no
              real content left underneath to keep. The rest of this page is R-multiples,
              absolute P&L and counts, none of which touch the balance, which is why only
              this panel is gated.
            */}
            {!data.startingEquitySet ? (
              <div className="flex flex-col items-start gap-3">
                <p className="text-[13px] text-on-surface-variant">
                  A monthly return is your P&amp;L for the month against the balance you started
                  with, so it cannot be shown until that balance is set. Everything else on this
                  page is measured in R or in cash and is unaffected.
                </p>
                <Button asChild size="sm" variant="outline">
                  <Link to="/settings">Set your starting balance</Link>
                </Button>
              </div>
            ) : data.monthlyReturns.length ? (
              <MonthlyReturnsChart data={data.monthlyReturns} />
            ) : (
              <p className="text-[13px] text-on-surface-variant">
                One bar per month, starting with the month of your first trade.
              </p>
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}

function AdherenceTab() {
  const {
    data: trend,
    isLoading: trendLoading,
    isError: trendFailed,
    refetch: refetchTrend,
  } = useQuery({
    queryKey: ["adherence-trend"],
    queryFn: () => adherenceService.trend(),
  });
  const {
    data: violations,
    isLoading: violationsLoading,
    isError: violationsFailed,
    refetch: refetchViolations,
  } = useQuery({
    queryKey: ["adherence-violations"],
    queryFn: () => adherenceService.violationSummary(),
  });
  const {
    data: distribution,
    isLoading: distributionLoading,
    isError: distributionFailed,
    refetch: refetchDistribution,
  } = useQuery({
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
          hint={trendFailed ? "not loaded" : `${points.length} trades`}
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
          hint={trendFailed ? "not loaded" : worst ? worst.instrument : undefined}
        />
        {/* A zero here is a finding — no violations — and a failed fetch is not. Both tiles
            read 0 for both, and "Rule violations 0" is the reading a trader is most likely
            to take at face value and stop checking. */}
        <MetricCard
          label="Rule violations"
          value={violationsFailed ? "—" : violationCount}
          hint={violationsFailed ? "not loaded" : undefined}
        />
        <MetricCard
          label="Cost of deviations"
          value={violationsFailed ? "—" : rMultiple(totalRCost)}
          tone={!violationsFailed && totalRCost < 0 ? "negative" : "neutral"}
          hint={violationsFailed ? "not loaded" : "estimated"}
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
          {trendFailed ? (
            <PanelFetchError what="Your adherence scores" onRetry={() => void refetchTrend()} />
          ) : points.length ? (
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
            {distributionFailed ? (
              <PanelFetchError
                what="The score distribution"
                onRetry={() => void refetchDistribution()}
              />
            ) : bucketed ? (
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
            {/* The empty state here does not merely report an absence, it awards a verdict —
                "every journalled trade followed its plan" — and a failed request produced the
                same empty rows an unblemished journal does. Of everything on this page that
                is the sentence a trader would most want to be true and least think to check,
                so the failure has to displace it rather than sit alongside it. */}
            {violationsFailed ? (
              <PanelFetchError
                what="Your logged violations"
                onRetry={() => void refetchViolations()}
              />
            ) : !rows.length ? (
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
