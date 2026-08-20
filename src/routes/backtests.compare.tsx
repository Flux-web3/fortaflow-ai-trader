import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, Sparkles, Trophy } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ComparisonEquityChart, comparisonColors } from "@/components/charts";
import { backtestService, comparisonService } from "@/lib/services";
import { currency, percent, rMultiple, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Backtest } from "@/lib/types";

export const Route = createFileRoute("/backtests/compare")({
  head: () => ({
    meta: [
      { title: "Compare Backtests — FortaFlow" },
      {
        name: "description",
        content:
          "Put two or three strategy runs side by side: overlaid equity curves, a full metric matrix and an AI verdict on which edge is stronger.",
      },
      { property: "og:title", content: "Compare Backtests — FortaFlow" },
      {
        property: "og:description",
        content: "Side-by-side strategy comparison with overlaid equity curves and an AI verdict.",
      },
    ],
  }),
  component: CompareBacktests,
});

const MAX = 3;

type Row = {
  label: string;
  value: (b: Backtest) => string;
  best?: (values: number[]) => number;
  num?: (b: Backtest) => number;
  higherIsBetter?: boolean;
};

const rows: Row[] = [
  {
    label: "Net return",
    value: (b) => percent(b.metrics.netReturnPct, { sign: true }),
    num: (b) => b.metrics.netReturnPct,
    higherIsBetter: true,
  },
  {
    label: "Profit factor",
    value: (b) => b.metrics.profitFactor.toFixed(2),
    num: (b) => b.metrics.profitFactor,
    higherIsBetter: true,
  },
  {
    label: "Win rate",
    value: (b) => percent(b.metrics.winRate),
    num: (b) => b.metrics.winRate,
    higherIsBetter: true,
  },
  {
    label: "Average R",
    value: (b) => rMultiple(b.metrics.avgR),
    num: (b) => b.metrics.avgR,
    higherIsBetter: true,
  },
  {
    label: "Expectancy",
    value: (b) => currency(b.metrics.expectancy, { sign: true }),
    num: (b) => b.metrics.expectancy,
    higherIsBetter: true,
  },
  {
    label: "Max drawdown",
    value: (b) => percent(b.metrics.maxDrawdownPct),
    num: (b) => b.metrics.maxDrawdownPct,
    higherIsBetter: true,
  },
  {
    label: "Risk / reward",
    value: (b) => `1 : ${b.metrics.riskReward.toFixed(2)}`,
    num: (b) => b.metrics.riskReward,
    higherIsBetter: true,
  },
  {
    label: "Max losing streak",
    value: (b) => String(b.metrics.maxLosingStreak),
    num: (b) => b.metrics.maxLosingStreak,
    higherIsBetter: false,
  },
  { label: "Total trades", value: (b) => String(b.metrics.totalTrades) },
  { label: "Period", value: (b) => `${shortDate(b.periodStart)} – ${shortDate(b.periodEnd)}` },
];

function CompareBacktests() {
  const { data: all, isLoading } = useQuery({
    queryKey: ["backtests"],
    queryFn: () => backtestService.list(),
  });
  const [selected, setSelected] = useState<string[]>([]);

  const ids = selected.length ? selected : (all ?? []).slice(0, 2).map((b) => b.id);
  const runs = (all ?? []).filter((b) => ids.includes(b.id));

  const { data: verdict } = useQuery({
    queryKey: ["comparison-verdict", ids.join(",")],
    queryFn: () => comparisonService.verdict(ids),
    enabled: runs.length >= 2,
  });

  function toggle(id: string) {
    setSelected((prev) => {
      const base = prev.length ? prev : ids;
      if (base.includes(id)) return base.length > 1 ? base.filter((x) => x !== id) : base;
      return base.length >= MAX ? [...base.slice(1), id] : [...base, id];
    });
  }

  return (
    <AppShell title="Strategy Comparison">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to backtests
        </Link>

        {isLoading ? (
          <Skeleton className="h-96 rounded-lg" />
        ) : (
          <>
            <Panel>
              <PanelHeader
                title="Select runs"
                subtitle={`Pick up to ${MAX} backtests to compare · ${runs.length} selected`}
              />
              <div className="mt-4 flex flex-wrap gap-2">
                {(all ?? []).map((b) => {
                  const active = ids.includes(b.id);
                  const colorIndex = ids.indexOf(b.id);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => toggle(b.id)}
                      className={cn(
                        "flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12px] transition-colors",
                        active
                          ? "border-primary bg-primary/10 text-on-surface"
                          : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
                      )}
                    >
                      {active ? (
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{
                            backgroundColor: comparisonColors[colorIndex % comparisonColors.length],
                          }}
                        />
                      ) : null}
                      <span className="max-w-[200px] truncate">{b.strategyName}</span>
                      <span className="data-mono text-[11px] text-on-surface-variant">
                        v{b.strategyVersion} · {b.instrument}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Panel>

            {runs.length < 2 ? (
              <Panel className="py-16 text-center">
                <h3 className="font-display text-lg font-semibold text-on-surface">
                  Select at least two runs
                </h3>
                <p className="mt-2 text-[13px] text-on-surface-variant">
                  Comparison needs two or more completed backtests.
                </p>
                <Button asChild className="mt-6">
                  <Link to="/backtests/new">Run a backtest</Link>
                </Button>
              </Panel>
            ) : (
              <>
                <Panel>
                  <PanelHeader
                    title="Equity curves"
                    subtitle="Normalised to percentage growth so different account sizes compare fairly"
                  />
                  <div className="pt-4">
                    <ComparisonEquityChart
                      series={runs.map((b, i) => ({
                        key: `run${i}`,
                        name: `${b.strategyName} v${b.strategyVersion}`,
                        points: b.equityCurve,
                      }))}
                    />
                  </div>
                  <div className="mt-4 flex flex-wrap gap-4 border-t border-outline-variant pt-4">
                    {runs.map((b, i) => (
                      <span
                        key={b.id}
                        className="flex items-center gap-2 text-[12px] text-on-surface-variant"
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: comparisonColors[i % comparisonColors.length] }}
                        />
                        {b.strategyName} v{b.strategyVersion}
                      </span>
                    ))}
                  </div>
                </Panel>

                {verdict ? (
                  <Panel className="border-primary/30 bg-primary/5">
                    <div className="flex items-center gap-2">
                      <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                      <span className="label-caps text-primary">Forta AI verdict</span>
                    </div>
                    <h3 className="mt-3 font-display text-base font-semibold text-on-surface">
                      {verdict.headline}
                    </h3>
                    <p className="mt-2 max-w-4xl text-[13px] leading-relaxed text-on-surface-variant">
                      {verdict.body}
                    </p>
                    <ul className="mt-4 flex flex-col gap-1.5">
                      {verdict.notes.map((note) => (
                        <li key={note} className="text-[12px] text-on-surface-variant">
                          · {note}
                        </li>
                      ))}
                    </ul>
                  </Panel>
                ) : null}

                <Panel padded={false}>
                  <div className="p-5">
                    <PanelHeader
                      title="Metric matrix"
                      subtitle="Best value in each row is highlighted"
                    />
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[720px] text-left">
                      <thead>
                        <tr className="border-y border-outline-variant bg-surface-container-low">
                          <th className="label-caps px-5 py-3 text-on-surface-variant">Metric</th>
                          {runs.map((b, i) => (
                            <th key={b.id} className="px-5 py-3">
                              <div className="flex items-center gap-2">
                                <span
                                  className="h-2 w-2 shrink-0 rounded-full"
                                  style={{
                                    backgroundColor: comparisonColors[i % comparisonColors.length],
                                  }}
                                />
                                <Link
                                  to="/backtests/$backtestId"
                                  params={{ backtestId: b.id }}
                                  className="max-w-[200px] truncate text-[13px] font-medium text-on-surface hover:text-primary"
                                >
                                  {b.strategyName}
                                </Link>
                                {verdict?.winnerId === b.id ? (
                                  <Trophy className="h-3.5 w-3.5 shrink-0 text-warning" />
                                ) : null}
                              </div>
                              <span className="data-mono text-[11px] text-on-surface-variant">
                                v{b.strategyVersion} · {b.instrument} · {b.timeframe}
                              </span>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((row) => {
                          const numbers = row.num ? runs.map(row.num) : [];
                          const bestValue = numbers.length
                            ? row.higherIsBetter
                              ? Math.max(...numbers)
                              : Math.min(...numbers)
                            : null;
                          return (
                            <tr
                              key={row.label}
                              className="border-b border-outline-variant last:border-0"
                            >
                              <td className="whitespace-nowrap px-5 py-3 text-[13px] text-on-surface-variant">
                                {row.label}
                              </td>
                              {runs.map((b, i) => {
                                const isBest =
                                  bestValue !== null && row.num ? row.num(b) === bestValue : false;
                                return (
                                  <td
                                    key={b.id}
                                    className={cn(
                                      "data-mono whitespace-nowrap px-5 py-3 text-[13px]",
                                      isBest ? "text-secondary" : "text-on-surface",
                                    )}
                                  >
                                    {row.value(b)}
                                    {isBest ? (
                                      <span className="ml-1.5 text-[11px]">best</span>
                                    ) : null}
                                    <span className="sr-only">{` for run ${i + 1}`}</span>
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </Panel>
              </>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
