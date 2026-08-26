import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, RotateCcw, ShieldCheck, Sparkles, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { stressTestService } from "@/lib/services";
import { stressReadiness, type StressReadiness } from "@/lib/stress/readiness";
import { count, dateTime, percent, ratio, rMultiple, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RobustnessBand, StressTest, StressTestScenarioResult } from "@/lib/types";

export const Route = createFileRoute("/backtests/$backtestId_/stress-test")({
  head: () => ({
    meta: [
      { title: "Stress test — FortaFlow" },
      {
        name: "description",
        content:
          "Re-price a completed backtest's trades under ten adverse assumptions — wider spreads, doubled slippage, missed entries, late fills and volatility regime shifts — and score how much of the edge survives.",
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

/**
 * Below this, the baseline is describing a sample rather than a strategy, and every Δ measured
 * against it inherits that. 30 is the floor lib/backtest/summary.ts already uses for the same
 * judgement, so the two do not contradict each other.
 */
const MEANINGFUL_SAMPLE = 30;

/**
 * Scenario expectancy is carried in R at three decimals, and the shared helper's
 * one-decimal default would flatten the very differences these scenarios exist to expose.
 * Two decimals is the resolution that shows them; the option carries it.
 */
const expectancyR = (value: number) => rMultiple(value, { digits: 2 });

const numericCell = (value: number) =>
  cn("data-mono whitespace-nowrap px-5 py-3 text-right type-value tabular-nums", toneFor(value));

/**
 * What to say when the baseline cannot carry a verdict, rather than showing one anyway.
 *
 * All four of these states otherwise render the bottom of the scale — 0 / 100, a red
 * "Overfit Risk" pill and copy about a result fitted to its sample — and in none of them is
 * overfitting the cause. The losing-baseline case is worse than merely unhelpful: it pairs
 * that verdict with a table in which every scenario that made the strategy worse is reported
 * as a percentage improvement. See lib/stress/readiness.ts for what each state means and why
 * they are distinguished.
 *
 * Worded to point at the actual next move. "Overfit Risk" on a run that filled no trades
 * would send a trader to loosen rules that may be perfectly sound.
 */
const notReadyCopy: Record<
  Exclude<StressReadiness["state"], "ready">,
  (baseline: StressTest["baseline"]) => { title: string; lead: string; next: string }
> = {
  "no-trades": () => ({
    title: "Nothing to stress",
    lead: "The run completed but filled no trades. Every scenario here makes one assumption worse and measures what that costs the trades the run actually took, so with no trades there is nothing to make worse and no expectancy to erode.",
    next: "Re-run the backtest over a period and with entry conditions that actually fill trades. Once it has realised trades, this page will have something to stress.",
  }),
  unmeasurable: (baseline) => ({
    title: "The baseline cannot be measured",
    lead: `The run recorded ${count(baseline.trades)} ${baseline.trades === 1 ? "trade" : "trades"}, but their R-multiples do not add up to a finite expectancy — at least one of them is missing or is not a number. Every figure on this page is a ratio against that expectancy.`,
    next: "This is a fault in the stored run rather than a property of the strategy. Re-run the backtest, and if it happens again the trade records are the place to look.",
  }),
  flat: (baseline) => ({
    title: "No edge to erode",
    lead: `The run recorded ${count(baseline.trades)} ${baseline.trades === 1 ? "trade" : "trades"} with an expectancy of exactly 0.00R. A stress test measures how much of an edge survives once the assumptions get worse, and this run did not establish one in either direction.`,
    next: "Every scenario would report a total collapse, which would say more about dividing by zero than about the strategy. Get the baseline off zero first — then the deltas here start to mean something.",
  }),
  negative: (baseline) => ({
    title: "The baseline loses money",
    lead: `Across ${count(baseline.trades)} ${baseline.trades === 1 ? "trade" : "trades"} this run averaged ${expectancyR(baseline.expectancy)} per trade, so there is no edge for a worse assumption to erode.`,
    next: "Scenarios here are measured as a percentage of the baseline, and a bigger loss divided by a loss comes out positive — every scenario that made this worse would be reported as an improvement. The rules need to clear zero before making them harder tells you anything.",
  }),
};

function StressTestPage() {
  const { backtestId } = Route.useParams();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["stress-test", backtestId],
    queryFn: () => stressTestService.run(backtestId),
  });

  if (isLoading) {
    return (
      <AppShell title="Stress Test">
        <div role="status" aria-live="polite">
          <span className="sr-only">Running the stress scenarios</span>
          <Skeleton className="h-96 rounded-lg" />
        </div>
      </AppShell>
    );
  }

  // Separate from "backtest not found" below. A dropped request tells the trader nothing
  // about their strategy, and rendering the not-found copy for it says something false.
  if (isError) {
    return (
      <AppShell title="Stress Test">
        <Panel className="border-destructive py-16 text-center">
          <h2 className="type-section-title text-on-surface">Could not run the stress test</h2>
          <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
            The request for these scenarios did not come back, so no robustness score was
            calculated. Nothing here is a judgement on the strategy.
          </p>
          <Button className="mt-6" onClick={() => void refetch()}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        </Panel>
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Stress Test">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Backtest not found</h2>
          <p className="mt-2 type-value text-on-surface-variant">
            A stress test re-prices the trades a completed backtest took, so there is nothing to
            stress here.
          </p>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  // The run exists, but three kinds of baseline cannot carry a verdict — and all three
  // otherwise render as "Overfit Risk", 0 / 100. Checked before anything below reads
  // `data.band` or `data.robustnessScore`, because those are the values that are wrong.
  const readiness = stressReadiness(data.baseline);
  if (readiness.state !== "ready") {
    const copy = notReadyCopy[readiness.state](data.baseline);
    return (
      <AppShell title="Stress Test">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">{copy.title}</h2>
          <p className="mx-auto mt-3 max-w-xl type-value text-on-surface-variant">{copy.lead}</p>
          <p className="mx-auto mt-3 max-w-xl type-value text-on-surface-variant">{copy.next}</p>
          <Button asChild className="mt-6">
            <Link to="/backtests/$backtestId" params={{ backtestId }}>
              Back to results
            </Link>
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

  const baselineStats: { label: string; value: string; tone?: string }[] = [
    { label: "Trades", value: count(base.trades) },
    { label: "Win rate", value: percent(base.winRate) },
    { label: "Expectancy", value: expectancyR(base.expectancy) },
    // Profit factor is gross win over gross loss — dimensionless. ratio() also prints the
    // zero-gross-loss case as ∞ rather than the literal Infinity a bare toFixed(2) returns.
    { label: "Profit factor", value: ratio(base.profitFactor) },
    {
      label: "Net return",
      value: percent(base.netReturnPct, { sign: true }),
      tone: toneFor(base.netReturnPct),
    },
    { label: "Max drawdown", value: percent(base.maxDrawdownPct), tone: "text-destructive" },
  ];

  const thinSample = base.trades < MEANINGFUL_SAMPLE;

  return (
    <AppShell title="Stress Test">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests/$backtestId"
          params={{ backtestId }}
          className="inline-flex items-center gap-2 type-value text-on-surface-variant transition-colors hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" /> Back to results
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate type-page-title text-on-surface">{data.strategyName}</h2>
              <p className="data-mono mt-1 type-meta text-on-surface-variant">
                v{data.strategyVersion} · {count(base.trades)} baseline trades ·{" "}
                {count(data.results.length)} scenarios · run {dateTime(data.runAt)}
              </p>
            </div>
            <StatusPill status={band.tone} label={data.band} className="shrink-0" />
          </div>
        </Panel>

        {/*
          Every scenario on this page is measured as a delta against the baseline, so a thin
          baseline makes the robustness score thin too — a score of 92 over 11 trades is not a
          stronger claim than a score of 62 over 400. Said before the score rather than after.
        */}
        {thinSample ? (
          <div className="flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">
                The baseline is only {count(base.trades)} {base.trades === 1 ? "trade" : "trades"},
                so the robustness score is not statistically meaningful.
              </span>{" "}
              Each scenario re-prices that same short sequence, which means one trade flipping under
              a wider spread can move a scenario from pass to fail. Around {MEANINGFUL_SAMPLE}{" "}
              trades is where these deltas start to describe the rules rather than the sample. Read
              the score as a direction, not a grade.
            </p>
          </div>
        ) : null}

        <Panel>
          <PanelHeader
            title="Baseline"
            subtitle="The unstressed run every scenario below is measured against"
          />
          <div className="grid grid-cols-2 gap-x-6 gap-y-5 pt-5 sm:grid-cols-3 xl:grid-cols-6">
            {baselineStats.map((s) => (
              <div key={s.label}>
                <span className="label-caps text-on-surface-variant">{s.label}</span>
                <p
                  className={cn(
                    "data-mono mt-1.5 type-value tabular-nums",
                    s.tone ?? "text-on-surface",
                  )}
                >
                  {s.value}
                </p>
              </div>
            ))}
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <Panel>
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 shrink-0 text-on-surface-variant" />
              <span className="label-caps text-on-surface-variant">Robustness score</span>
            </div>
            <div className="mt-5 flex items-end gap-2">
              <span className="type-metric-hero text-on-surface">{data.robustnessScore}</span>
              <span className="data-mono pb-1 type-value text-on-surface-variant">/ 100</span>
            </div>
            <Progress value={data.robustnessScore} className="mt-5" />
            <p className="mt-3 type-meta text-on-surface-variant">
              The weighted share of baseline expectancy that survives across all{" "}
              {count(data.results.length)} scenarios. {count(passed)} passed.
            </p>
          </Panel>

          <Panel>
            <PanelHeader
              title={`What "${data.band}" means`}
              subtitle="Bands are cut at 90, 75, 55 and 40"
            />
            <p className="mt-4 type-value text-on-surface-variant">{band.note}</p>
            <div className="mt-5 flex flex-col gap-1">
              {bandScale.map((row) => (
                <div
                  key={row.band}
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-md px-3 py-2 type-value",
                    row.band === data.band
                      ? "bg-surface-container-high font-semibold text-on-surface"
                      : "text-on-surface-variant",
                  )}
                >
                  <span className="min-w-0 truncate">
                    {row.band}
                    {/* The band a run landed in was marked by surface tint alone, which a
                        screen reader does not see and a washed-out display may not either. */}
                    {row.band === data.band ? (
                      <span className="ml-2 label-caps text-on-surface-variant">this run</span>
                    ) : null}
                  </span>
                  <span className="data-mono shrink-0 type-meta tabular-nums">{row.range}</span>
                </div>
              ))}
            </div>
          </Panel>
        </div>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Scenario results"
              subtitle="Each row re-prices the same realised trades with one assumption made worse"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left">
              <thead className="bg-surface-raised">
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
                    className="border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-highest"
                  >
                    <td className="px-5 py-3">
                      <p className="type-value text-on-surface">{row.scenario.name}</p>
                      <p className="mt-0.5 type-meta text-on-surface-variant">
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
          {/*
            Stated where the numbers are, because the difference is easy to misread as a
            stronger claim than it is. Every row above works from the trades the run already
            took — adjusting their R-multiples, or dropping some of them — and none replays
            the strategy against price bars. The limitation that follows is worth a sentence:
            a cost large enough to have stopped an entry from ever triggering still shows the
            trade taken, merely charged.
          */}
          <div className="border-t border-outline-variant p-5">
            <p className="type-meta text-on-surface-variant">
              <span className="label-caps mr-2 text-on-surface-variant">How this is measured</span>
              Each scenario works from the {count(base.trades)} trades this run already took,
              adjusting their R-multiples — or dropping some of them, where the scenario says so —
              and recomputing expectancy from what is left. The strategy is not re-simulated against
              price bars, so no scenario can add a trade or move where one entered: a wider spread
              charges every entry more, but cannot remove an entry that would no longer have
              triggered under it. Net return and drawdown are rescaled from the baseline in
              proportion to R rather than re-derived from equity.
            </p>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel className="border-primary/40 bg-surface-container-high">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-on-surface-variant" />
              {/*
                Not "AI read". buildStressTest names the scenarios that hurt this
                strategy most and whether any broke it outright — both taken from the
                scenario results in the table beside it, so the sentence is a summary
                of visible arithmetic rather than a model's opinion of it.

                Emphasis is a surface step plus a primary border. The bg-primary/5 this
                replaced was passed to Panel in className, where twMerge resolved it
                against Panel's own bg-surface-container and dropped the real surface,
                leaving a tint too faint to see against the canvas.
              */}
              <span className="label-caps text-on-surface-variant">What the scenarios showed</span>
            </div>
            <p className="mt-3 type-value text-on-surface-variant">{data.summary}</p>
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
                    /* These cards sit inside a bg-surface-container Panel, so the severity
                       needs a surface step of its own plus the border — the /5 washes this
                       replaced were invisible against the panel behind them. The StatusPill
                       states pass/warning/fail in words, so nothing rests on colour alone. */
                    className={cn(
                      "rounded-lg border bg-surface-container-high p-4",
                      row.status === "fail" ? "border-destructive" : "border-warning",
                    )}
                  >
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                      <span className="min-w-0 truncate type-value font-semibold text-on-surface">
                        {row.scenario.name}
                      </span>
                      <StatusPill {...statusPill[row.status]} dot={false} />
                    </div>
                    <p className="mt-2 type-meta text-on-surface-variant">
                      Expectancy moves {percent(row.deltaExpectancyPct, { sign: true })} to{" "}
                      {expectancyR(row.expectancy)} per trade across {count(row.trades)} trades.
                    </p>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="mt-5 flex items-center gap-2 rounded-lg border border-secondary/60 bg-surface-container-high p-4">
                <ShieldCheck className="h-4 w-4 shrink-0 text-secondary" />
                <span className="type-value text-on-surface-variant">
                  Every scenario kept at least 70% of baseline expectancy.
                </span>
              </div>
            )}
          </Panel>
        </div>

        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <p className="type-meta text-on-surface-variant">
            <span className="label-caps mr-2 text-on-surface-variant">Disclaimer</span>
            {data.disclaimer}
          </p>
        </div>
      </div>
    </AppShell>
  );
}
