import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { History, Plus, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { compareNav } from "@/components/layout/nav";
import { Callout, EmptyState, Frame, StatStrip } from "@/components/ui/report";
import { Sparkline } from "@/components/charts";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { backtestService } from "@/lib/services";
import { count, percent, ratio, shortDate, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/backtests/")({
  head: () => ({
    meta: [
      { title: "Backtests — FortaFlow" },
      {
        name: "description",
        content:
          "Every backtest run with profit factor, win rate, drawdown and net return, grouped by strategy version.",
      },
      { property: "og:title", content: "Backtests — FortaFlow" },
      {
        property: "og:description",
        content: "Compare strategy performance across instruments and periods.",
      },
    ],
  }),
  component: BacktestList,
});

function BacktestList() {
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["backtests"],
    queryFn: () => backtestService.list(),
  });

  return (
    <AppShell
      title="Backtests"
      action={
        <div className="flex items-center gap-2">
          {/*
            Comparison's only other entry point is the nested link in `AppSidebar`, and
            that sidebar is `hidden … md:flex` — so below 768px the compare screen was a
            finished route with no way in. This is the right place for it regardless of
            width: you compare runs *from* a run history, which makes it a contextual
            action on this page rather than a destination of its own.

            Gated at two runs because that is when the feature starts to mean anything.
            One run has nothing to compare against and zero runs has nothing at all, and
            an affordance that leads to an empty screen is worse than no affordance —
            the reader learns to distrust the next one.

            Icon-only below `sm`, where the two buttons would otherwise crowd the title.
            `aria-label` carries the name in that state; it repeats the visible text at
            wider widths, which is harmless because it is the same string.
          */}
          {(data?.length ?? 0) >= 2 ? (
            <Button asChild size="sm" variant="outline">
              <Link to={compareNav.to} aria-label={compareNav.label}>
                <compareNav.icon className="h-4 w-4" />
                <span className="hidden sm:inline">{compareNav.label}</span>
              </Link>
            </Button>
          ) : null}
          <Button asChild size="sm">
            <Link to="/backtests/new" aria-label="Run backtest">
              <Plus className="h-4 w-4" /> Run <span className="hidden sm:inline">backtest</span>
            </Link>
          </Button>
        </div>
      }
    >
      {isLoading ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading your backtest history…</span>
          <Skeleton className="h-72 rounded-lg" />
        </div>
      ) : isError ? (
        /* A failed read is not an empty library. The empty state below reads as "you
           have never run a backtest", which is the wrong story — and the worst possible
           one to tell a trader deciding whether a strategy has been tested at all. */
        <Callout
          tone="danger"
          role="alert"
          title="Could not load your backtests"
          action={
            <Button size="sm" variant="outline" onClick={() => void refetch()}>
              <RefreshCw className="h-3.5 w-3.5" /> Try again
            </Button>
          }
        >
          {error instanceof Error ? error.message : "The request did not come back."}
        </Callout>
      ) : data?.length ? (
        <div className="flex flex-col gap-6">
          <StatStrip
            columns={4}
            items={[
              { label: "Runs", value: count(data.length) },
              {
                label: "Strategies tested",
                value: count(new Set(data.map((b) => b.strategyId)).size),
              },
              {
                label: "Ended up",
                value: count(data.filter((b) => b.metrics.netReturnPct > 0).length),
                hint: "runs with a positive net return",
              },
              {
                label: "Latest run",
                value: shortDate(data[0]!.runAt),
                hint: `${data[0]!.strategyName}`,
              },
            ]}
          />
          <Frame
            title="Run history"
            meta={`${count(data.length)} ${data.length === 1 ? "run" : "runs"}, newest first`}
            bodyClassName="p-0"
          >
            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-left">
                <thead>
                  <tr className="border-b border-outline-variant">
                    {[
                      "Strategy",
                      "Equity",
                      "Instrument",
                      "Period",
                      "Trades",
                      "Win rate",
                      "PF",
                      "Net",
                      "Max DD",
                      "Status",
                    ].map((header) => (
                      <th
                        key={header}
                        className="label-caps whitespace-nowrap px-3 py-3 font-normal text-on-surface-variant"
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.map((backtest) => (
                    <tr
                      key={backtest.id}
                      className="border-b border-outline-variant/70 transition-colors last:border-0 hover:bg-surface-container"
                    >
                      <td className="px-5 py-3">
                        <Link
                          to="/backtests/$backtestId"
                          params={{ backtestId: backtest.id }}
                          className="block max-w-[220px] truncate type-value font-medium text-on-surface hover:underline"
                        >
                          {backtest.strategyName}
                          <span className="data-mono ml-1.5 type-meta text-on-surface-variant">
                            v{backtest.strategyVersion}
                          </span>
                        </Link>
                      </td>
                      {/* A shape, not a figure: the net return column carries the number. */}
                      <td className="px-4 py-1" aria-hidden="true">
                        {backtest.equityCurve.length < 2 ? (
                          <span className="type-meta text-on-surface-variant">—</span>
                        ) : (
                          <div className="h-10 w-28">
                            <Sparkline
                              data={backtest.equityCurve}
                              positive={backtest.metrics.netReturnPct >= 0}
                              height={40}
                            />
                          </div>
                        )}
                      </td>
                      <td className="data-mono whitespace-nowrap px-3 py-3 type-value text-on-surface">
                        {backtest.instrument} · {backtest.timeframe}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 type-meta text-on-surface-variant">
                        {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                      </td>
                      <td className="data-mono px-3 py-3 type-value tabular-nums text-on-surface">
                        {count(backtest.metrics.totalTrades)}
                      </td>
                      <td className="data-mono px-3 py-3 type-value tabular-nums text-on-surface">
                        {percent(backtest.metrics.winRate)}
                      </td>
                      {/* Profit factor left untinted. Its threshold is 1.00 and the number
                        itself says which side of it you are on, so a colour would be the
                        only carrier of nothing the digits do not already state — and this
                        column reads at a glance either way. */}
                      <td className="data-mono px-3 py-3 type-value tabular-nums text-on-surface">
                        {ratio(backtest.metrics.profitFactor)}
                      </td>
                      {/* toneFor, not `>= 0`. A flat 0.00% is neither a gain nor a loss, and
                        the inline comparison painted it green — the same bug that was in
                        the Strategy DNA table. One helper means one answer everywhere. */}
                      <td
                        className={cn(
                          "data-mono px-3 py-3 type-value tabular-nums",
                          toneFor(backtest.metrics.netReturnPct),
                        )}
                      >
                        {percent(backtest.metrics.netReturnPct, { sign: true })}
                      </td>
                      {/* Drawdown is red as a category, not as a sign: it is a cost column and
                        cannot go the other way, so there is no direction for the colour to
                        encode and nothing is being carried by it alone. */}
                      <td className="data-mono px-3 py-3 type-value tabular-nums text-destructive">
                        {percent(backtest.metrics.maxDrawdownPct)}
                      </td>
                      <td className="px-5 py-3">
                        <StatusPill status={backtest.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Frame>
        </div>
      ) : (
        <EmptyState
          icon={<History className="h-5 w-5" />}
          title="No backtests yet"
          action={
            <Button asChild size="sm">
              <Link to="/backtests/new">
                <Plus className="h-4 w-4" /> Run your first backtest
              </Link>
            </Button>
          }
        >
          A backtest replays one of your strategies bar by bar over real price history, so you find
          out how it would have behaved before you risk anything on it.
        </EmptyState>
      )}
    </AppShell>
  );
}
