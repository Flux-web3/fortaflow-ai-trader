import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { backtestService } from "@/lib/services";
import { percent, shortDate } from "@/lib/format";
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
      { property: "og:description", content: "Compare strategy performance across instruments and periods." },
    ],
  }),
  component: BacktestList,
});

function BacktestList() {
  const { data, isLoading } = useQuery({ queryKey: ["backtests"], queryFn: () => backtestService.list() });

  return (
    <AppShell
      title="Backtests"
      action={
        <div className="flex items-center gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to="/backtests/compare">Compare</Link>
          </Button>
          <Button asChild size="sm">
            <Link to="/backtests/new">
              <Plus className="h-4 w-4" /> Run backtest
            </Link>
          </Button>
        </div>
      }
    >
      {isLoading ? (
        <Skeleton className="h-72 rounded-lg" />
      ) : (
        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader title="Run history" subtitle={`${data?.length ?? 0} completed runs`} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left">
              <thead>
                <tr className="border-y border-outline-variant bg-surface-container-low">
                  {["Strategy", "Instrument", "Period", "Trades", "Win rate", "PF", "Net", "Max DD", "Status"].map(
                    (header) => (
                      <th
                        key={header}
                        className="label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant"
                      >
                        {header}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {(data ?? []).map((backtest) => (
                  <tr
                    key={backtest.id}
                    className="border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-high"
                  >
                    <td className="px-5 py-3">
                      <Link
                        to="/backtests/$backtestId"
                        params={{ backtestId: backtest.id }}
                        className="block max-w-[220px] truncate text-[13px] font-medium text-on-surface hover:text-primary"
                      >
                        {backtest.strategyName}
                        <span className="data-mono ml-1.5 text-[11px] text-on-surface-variant">
                          v{backtest.strategyVersion}
                        </span>
                      </Link>
                    </td>
                    <td className="data-mono whitespace-nowrap px-5 py-3 text-[13px] text-on-surface">
                      {backtest.instrument} · {backtest.timeframe}
                    </td>
                    <td className="whitespace-nowrap px-5 py-3 text-[12px] text-on-surface-variant">
                      {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                    </td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">
                      {backtest.metrics.totalTrades}
                    </td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">
                      {percent(backtest.metrics.winRate)}
                    </td>
                    <td
                      className={cn(
                        "data-mono px-5 py-3 text-[13px]",
                        backtest.metrics.profitFactor >= 1 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {backtest.metrics.profitFactor.toFixed(2)}
                    </td>
                    <td
                      className={cn(
                        "data-mono px-5 py-3 text-[13px]",
                        backtest.metrics.netReturnPct >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {percent(backtest.metrics.netReturnPct, { sign: true })}
                    </td>
                    <td className="data-mono px-5 py-3 text-[13px] text-destructive">
                      {percent(backtest.metrics.maxDrawdownPct)}
                    </td>
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-3">
                        <StatusPill status={backtest.status} />
                        <Link
                          to="/backtests/$backtestId_/stress-test"
                          params={{ backtestId: backtest.id }}
                          className="whitespace-nowrap text-[12px] text-on-surface-variant hover:text-primary"
                        >
                          Stress test
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </AppShell>
  );
}
