import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ShieldCheck, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { stressTestService } from "@/lib/services";
import { dateTime, percent } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RobustnessBand, StressTestScenarioResult } from "@/lib/types";

export const Route = createFileRoute("/backtests/$backtestId_/stress-test")({
  head: () => ({
    meta: [
      { title: "Stress test — FortaFlow" },
      {
        name: "description",
        content:
          "Re-run a backtest under eight adverse scenarios — wider spreads, doubled slippage, missed entries, late fills and volatility regime shifts — and score how much of the edge survives.",
      },
      { property: "og:title", content: "Stress test — FortaFlow" },
      {
        property: "og:description",
        content: "How much of your edge survives once the assumptions get worse?",
      },
    ],
  }),
  component: StressTestPage,
});

type ScenarioStatus = StressTestScenarioResult["status"];

const statusPill: Record<ScenarioStatus, { status: StatusTone; label: string }> = {
  pass: { status: "active", label: "Pass" },
  warning: { status: "warning", label: "Warning" },
  fail: { status: "failed", label: "Fail" },
};

/** What each band actually means for the trader, so the score is never shown as a bare number. */
const bandCopy: Record<RobustnessBand, { tone: StatusTone; note: string }> = {
  Robust: {
    tone: "active",
    note: "Expectancy held up across every scenario. The edge does not rest on a single favourable assumption, so live results should track the simulation reasonably closely.",
  },
  "Moderately Robust": {
    tone: "active",
    note: "Expectancy survives most scenarios but takes a real dent in a few. Reasonable to trade at reduced size while you check whether the weak spots show up in live fills.",
  },
  Fragile: {
    tone: "warning",
    note: "Several scenarios push expectancy close to zero. The edge is real in this sample but leans on conditions that may not repeat — tighten costs and execution before scaling.",
  },
  Experimental: {
    tone: "warning",
    note: "Most scenarios break the edge. Treat this as a hypothesis rather than a strategy, and keep it in simulation until the sensitive assumptions have been validated.",
  },
  "Overfit Risk": {
    tone: "failed",
    note: "Expectancy collapses under nearly every perturbation, which is the signature of a result fitted to this exact sample. Do not trade it without a fresh out-of-sample test.",
  },
};

/** The whole ladder, so a reader can see where their score sits rather than only their own band. */
const bandScale: { band: RobustnessBand; range: string }[] = [
  { band: "Robust", range: "90–100" },
  { band: "Moderately Robust", range: "75–89" },
  { band: "Fragile", range: "55–74" },
  { band: "Experimental", range: "40–54" },
  { band: "Overfit Risk", range: "0–39" },
];

const columns = [
  { label: "Scenario", align: "" },
  { label: "Expectancy", align: "text-right" },
  { label: "Net return", align: "text-right" },
  { label: "Δ vs baseline", align: "text-right" },
  { label: "Status", align: "text-right" },
];

/** Scenario expectancy is carried in R at three decimals; the shared rMultiple() helper rounds to
 *  one, which flattens the very differences these scenarios exist to expose. */
const expectancyR = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}R`;

const numericCell = (value: number) =>
  cn(
    "data-mono whitespace-nowrap px-5 py-3 text-right text-[13px]",
    value >= 0 ? "text-secondary" : "text-destructive",
  );

function StressTestPage() {
  const { backtestId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["stress-test", backtestId],
    queryFn: () => stressTestService.run(backtestId),
  });

  if (isLoading) {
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
          <p className="mt-2 text-[13px] text-on-surface-variant">
            A stress test re-runs a completed backtest, so there is nothing to stress here.
          </p>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const base = data.baseline;
  const band = bandCopy[data.band];
  const passed = data.results.filter((r) => r.status === "pass").length;
  const weakest = [...data.results]
    .sort((a, b) => a.deltaExpectancyPct - b.deltaExpectancyPct)
    .filter((r) => r.status !== "pass")
    .slice(0, 3);

  const baselineStats: { label: string; value: string | number; tone?: string }[] = [
    { label: "Trades", value: base.trades },
    { label: "Win rate", value: percent(base.winRate) },
    { label: "Expectancy", value: expectancyR(base.expectancy) },
    { label: "Profit factor", value: base.profitFactor.toFixed(2) },
    {
      label: "Net return",
      value: percent(base.netReturnPct, { sign: true }),
      tone: base.netReturnPct >= 0 ? "text-secondary" : "text-destructive",
    },
    { label: "Max drawdown", value: percent(base.maxDrawdownPct), tone: "text-destructive" },
  ];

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
                v{data.strategyVersion} · {data.results.length} scenarios · run{" "}
                {dateTime(data.runAt)}
              </p>
            </div>
            <StatusPill status={band.tone} label={data.band} className="shrink-0" />
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Baseline"
            subtitle="The unstressed run every scenario below is measured against"
          />
          <div className="grid grid-cols-2 gap-x-6 gap-y-5 pt-5 sm:grid-cols-3 xl:grid-cols-6">
            {baselineStats.map((s) => (
              <div key={s.label}>
                <span className="label-caps text-on-surface-variant">{s.label}</span>
                <p className={cn("data-mono mt-1.5 text-[15px]", s.tone ?? "text-on-surface")}>
                  {s.value}
                </p>
              </div>
            ))}
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <Panel>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-primary" />
              <span className="label-caps text-primary">Robustness score</span>
            </div>
            <div className="mt-5 flex items-end gap-2">
              <span className="data-mono text-[44px] leading-none text-on-surface">
                {data.robustnessScore}
              </span>
              <span className="data-mono pb-1 text-[15px] text-on-surface-variant">/ 100</span>
            </div>
            <Progress value={data.robustnessScore} className="mt-5" />
            <p className="mt-3 text-[12px] leading-relaxed text-on-surface-variant">
              The weighted share of baseline expectancy that survives across all{" "}
              {data.results.length} scenarios. {passed} passed.
            </p>
          </Panel>

          <Panel>
            <PanelHeader
              title={`What "${data.band}" means`}
              subtitle="Bands are cut at 90, 75, 55 and 40"
            />
            <p className="mt-4 text-[13px] leading-relaxed text-on-surface-variant">{band.note}</p>
            <div className="mt-5 flex flex-col gap-1">
              {bandScale.map((row) => (
                <div
                  key={row.band}
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md px-3 py-2 text-[13px]",
                    row.band === data.band
                      ? "bg-surface-container-high text-on-surface"
                      : "text-on-surface-variant",
                  )}
                >
                  <span className="min-w-0 truncate">{row.band}</span>
                  <span className="data-mono shrink-0 text-[12px]">{row.range}</span>
                </div>
              ))}
            </div>
          </Panel>
        </div>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Scenario results"
              subtitle="Each row re-runs the same trade sequence with one assumption made worse"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left">
              <thead className="bg-surface-container-low">
                <tr className="border-y border-outline-variant">
                  {columns.map((c) => (
                    <th
                      key={c.label}
                      className={cn(
                        "label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant",
                        c.align,
                      )}
                    >
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.results.map((row) => (
                  <tr
                    key={row.scenario.id}
                    className="border-b border-outline-variant last:border-0"
                  >
                    <td className="px-5 py-3">
                      <p className="text-[13px] text-on-surface">{row.scenario.name}</p>
                      <p className="mt-0.5 text-[12px] text-on-surface-variant">
                        <span className="capitalize">{row.scenario.category}</span> ·{" "}
                        {row.scenario.description}
                      </p>
                    </td>
                    <td className={numericCell(row.expectancy)}>{expectancyR(row.expectancy)}</td>
                    <td className={numericCell(row.netReturnPct)}>
                      {percent(row.netReturnPct, { sign: true })}
                    </td>
                    <td className={numericCell(row.deltaExpectancyPct)}>
                      {percent(row.deltaExpectancyPct, { sign: true })}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <StatusPill {...statusPill[row.status]} dot={false} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel className="border-primary/30 bg-primary/5">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-primary" />
              {/*
                Not "AI read". buildStressTest names the scenarios that hurt this
                strategy most and whether any broke it outright — both taken from the
                scenario results in the table beside it, so the sentence is a summary
                of visible arithmetic rather than a model's opinion of it.
              */}
              <span className="label-caps text-primary">What the scenarios showed</span>
            </div>
            <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
              {data.summary}
            </p>
          </Panel>

          <Panel>
            <PanelHeader
              title="Weakest scenarios"
              subtitle={weakest.length ? "Where the edge thins first" : "Nothing broke the edge"}
            />
            {weakest.length ? (
              <ul className="mt-5 flex flex-col gap-3">
                {weakest.map((row) => (
                  <li
                    key={row.scenario.id}
                    className={cn(
                      "rounded-lg border p-4",
                      row.status === "fail"
                        ? "border-destructive/30 bg-destructive/5"
                        : "border-warning/30 bg-warning/5",
                    )}
                  >
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                      <span className="min-w-0 truncate text-[13px] font-semibold text-on-surface">
                        {row.scenario.name}
                      </span>
                      <StatusPill {...statusPill[row.status]} dot={false} />
                    </div>
                    <p className="mt-2 text-[12px] leading-relaxed text-on-surface-variant">
                      Expectancy moves {percent(row.deltaExpectancyPct, { sign: true })} to{" "}
                      {expectancyR(row.expectancy)} per trade across {row.trades} trades.
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="mt-5 flex items-center gap-2 rounded-lg border border-secondary/30 bg-secondary/5 p-4">
                <ShieldCheck className="h-4 w-4 shrink-0 text-secondary" />
                <span className="text-[13px] text-on-surface-variant">
                  Every scenario kept at least 70% of baseline expectancy.
                </span>
              </div>
            )}
          </Panel>
        </div>

        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <p className="text-[12px] leading-relaxed text-on-surface-variant">
            <span className="label-caps mr-2 text-on-surface-variant">Disclaimer</span>
            {data.disclaimer}
          </p>
        </div>
      </div>
    </AppShell>
  );
}
