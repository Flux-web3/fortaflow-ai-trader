import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ShieldAlert, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { backtestService, stressTestService } from "@/lib/services";
import { percent } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RobustnessBand, StressTestScenarioResult } from "@/lib/types";

export const Route = createFileRoute("/backtests/$backtestId_/stress-test")({
  head: () => ({
    meta: [
      { title: "Stress test — FortaFlow" },
      {
        name: "description",
        content:
          "Run eight adverse scenarios against a backtest — costs, slippage, missed entries and regime shifts — and score how robust the edge really is.",
      },
      { property: "og:title", content: "Stress test — FortaFlow" },
      {
        property: "og:description",
        content: "Robustness scoring for a trading strategy under adverse simulated conditions.",
      },
    ],
  }),
  component: StressTestPage,
});

const bandTone: Record<RobustnessBand, string> = {
  Robust: "border-secondary/40 bg-secondary/10 text-secondary",
  "Moderately Robust": "border-primary/40 bg-primary/10 text-primary",
  Fragile: "border-warning/40 bg-warning/10 text-warning",
  Experimental: "border-warning/40 bg-warning/10 text-warning",
  "Overfit Risk": "border-destructive/40 bg-destructive/10 text-destructive",
};

const statusTone: Record<StressTestScenarioResult["status"], string> = {
  pass: "border-secondary/30 bg-secondary/15 text-secondary",
  warning: "border-warning/30 bg-warning/15 text-warning",
  fail: "border-destructive/30 bg-destructive/15 text-destructive",
};

function StressTestPage() {
  const { backtestId } = Route.useParams();
  const backtest = useQuery({
    queryKey: ["backtest", backtestId],
    queryFn: () => backtestService.get(backtestId),
  });
  const { data, isLoading } = useQuery({
    queryKey: ["stress-test", backtestId],
    queryFn: () => stressTestService.run(backtestId),
  });

  if (isLoading || backtest.isLoading) {
    return (
      <AppShell title="Stress Test">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Stress Test">
        <Panel className="py-16 text-center">
          <h2 className="font-display text-lg font-semibold text-on-surface">Backtest not found</h2>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const b = data.baseline;
  const failing = data.results.filter((r) => r.status !== "pass");

  return (
    <AppShell title="Stress Test">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests/$backtestId"
          params={{ backtestId }}
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to results
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate font-display text-xl font-bold text-on-surface">
                {data.strategyName}
              </h2>
              <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
                v{data.strategyVersion} · {b.trades} baseline trades · {percent(b.winRate)} win rate ·{" "}
                {b.expectancy.toFixed(2)}R expectancy · PF {b.profitFactor.toFixed(2)}
              </p>
            </div>
            <span
              className={cn(
                "shrink-0 rounded-full border px-3 py-1 text-[11px] font-semibold uppercase tracking-wide",
                bandTone[data.band],
              )}
            >
              {data.band}
            </span>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard
            label="Robustness score"
            value={`${data.robustnessScore}/100`}
            tone={data.robustnessScore >= 75 ? "positive" : data.robustnessScore >= 55 ? "accent" : "negative"}
            hint={data.band}
            className="xl:row-span-1"
          />
          <MetricCard label="Scenarios passed" value={`${data.results.length - failing.length}/${data.results.length}`} />
          <MetricCard
            label="Baseline expectancy"
            value={`${b.expectancy.toFixed(2)}R`}
            tone={b.expectancy >= 0 ? "positive" : "negative"}
          />
          <MetricCard
            label="Worst scenario"
            value={`${Math.min(...data.results.map((r) => r.deltaExpectancyPct)).toFixed(0)}%`}
            tone="negative"
            hint="Δ expectancy"
          />
        </div>

        <Panel className="border-primary/30 bg-primary/5">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-primary" />
            <span className="label-caps text-primary">Forta AI read</span>
          </div>
          <p className="mt-3 max-w-4xl text-[13px] leading-relaxed text-on-surface-variant">
            {data.summary}
          </p>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Scenario results"
              subtitle="Each scenario re-simulates the same trade set under adverse assumptions"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left">
              <thead>
                <tr className="border-y border-outline-variant bg-surface-container-low">
                  {["Scenario", "Trades", "Win rate", "Expectancy", "PF", "Net return", "Δ vs baseline", "Status"].map(
                    (h) => (
                      <th key={h} className="label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant">
                        {h}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {data.results.map((r) => (
                  <tr
                    key={r.scenario.id}
                    className="border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-high"
                  >
                    <td className="px-5 py-3">
                      <p className="text-[13px] font-medium text-on-surface">{r.scenario.name}</p>
                      <p className="mt-0.5 max-w-[320px] text-[12px] text-on-surface-variant">
                        {r.scenario.description}
                      </p>
                    </td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">{r.trades}</td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">{percent(r.winRate)}</td>
                    <td
                      className={cn(
                        "data-mono px-5 py-3 text-[13px]",
                        r.expectancy >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {r.expectancy.toFixed(2)}R
                    </td>
                    <td className="data-mono px-5 py-3 text-[13px] text-on-surface">
                      {r.profitFactor.toFixed(2)}
                    </td>
                    <td
                      className={cn(
                        "data-mono px-5 py-3 text-[13px]",
                        r.netReturnPct >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {percent(r.netReturnPct, { sign: true })}
                    </td>
                    <td
                      className={cn(
                        "data-mono px-5 py-3 text-[13px]",
                        r.deltaExpectancyPct >= 0 ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {percent(r.deltaExpectancyPct, { sign: true, digits: 0 })}
                    </td>
                    <td className="px-5 py-3">
                      <span
                        className={cn(
                          "inline-flex rounded-full border px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide",
                          statusTone[r.status],
                        )}
                      >
                        {r.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <Panel>
          <PanelHeader title="How the score is banded" subtitle="Weighted survival of expectancy across all scenarios" />
          <div className="mt-4 grid gap-3 sm:grid-cols-5">
            {(
              [
                ["Robust", "90+"],
                ["Moderately Robust", "75–89"],
                ["Fragile", "55–74"],
                ["Experimental", "40–54"],
                ["Overfit Risk", "<40"],
              ] as [RobustnessBand, string][]
            ).map(([band, range]) => (
              <div
                key={band}
                className={cn(
                  "rounded-lg border px-3 py-3",
                  band === data.band ? bandTone[band] : "border-outline-variant bg-surface-container-low text-on-surface-variant",
                )}
              >
                <p className="text-[12px] font-semibold uppercase tracking-wide">{band}</p>
                <p className="data-mono mt-1 text-[12px]">{range}</p>
              </div>
            ))}
          </div>
        </Panel>

        <div className="flex items-start gap-2 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
          <p className="text-[12px] text-on-surface-variant">{data.disclaimer}</p>
        </div>
      </div>
    </AppShell>
  );
}
