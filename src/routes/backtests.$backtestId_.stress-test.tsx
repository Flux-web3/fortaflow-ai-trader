import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ChevronDown, RotateCcw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { RunNav } from "@/components/backtest/RunNav";
import {
  Callout,
  EmptyState,
  Frame,
  MetaItem,
  PageHeader,
  ReportSection,
} from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { usePresentationEvent } from "@/hooks/use-presentation-event";
import { stressScenarioService } from "@/lib/services/stressScenarioService";
import { SCENARIOS, type ScenarioMetrics, type ScenarioOutcome } from "@/lib/stress/scenarios";
import { sameBarFromCounts, sameBarSentence } from "@/lib/backtest/sameBar";
import { count, percent, rMultiple } from "@/lib/format";

/**
 * Stress scenarios (FFB-013): the same engine re-run on the same bars with ONE stated
 * assumption changed per scenario, shown beside the baseline with the difference. There is
 * deliberately no score, band or verdict — see src/lib/stress/scenarios.ts for why the old
 * weighted "robustness score" was withdrawn.
 */
export const Route = createFileRoute("/backtests/$backtestId_/stress-test")({
  head: () => ({
    meta: [
      { title: "Stress scenarios — FortaFlow" },
      {
        name: "description",
        content:
          "Re-run a completed backtest on the same bars with one assumption changed at a time — doubled costs, late entries, missed signals, each half of the data — and compare with the baseline.",
      },
    ],
  }),
  component: StressPage,
});

const signed = (v: number, f: (x: number) => string) => (v > 0 ? `+${f(v)}` : f(v));

const COLUMNS: {
  key: keyof ScenarioMetrics;
  label: string;
  value: (m: ScenarioMetrics) => string;
  delta: (d: ScenarioMetrics) => string;
}[] = [
  {
    key: "trades",
    label: "Trades",
    value: (m) => count(m.trades),
    delta: (d) => signed(d.trades, String),
  },
  {
    key: "netReturnPct",
    label: "Net return",
    value: (m) => percent(m.netReturnPct, { sign: true }),
    delta: (d) => signed(d.netReturnPct, (x) => `${x.toFixed(2)} pts`),
  },
  {
    key: "expectancyR",
    label: "Expectancy",
    value: (m) => rMultiple(m.expectancyR, { digits: 2 }),
    delta: (d) => signed(d.expectancyR, (x) => `${x.toFixed(2)}R`),
  },
  {
    key: "winRatePct",
    label: "Win rate",
    value: (m) => percent(m.winRatePct),
    delta: (d) => signed(d.winRatePct, (x) => `${x.toFixed(1)} pts`),
  },
  {
    key: "maxDrawdownPct",
    label: "Max drawdown",
    value: (m) => percent(m.maxDrawdownPct),
    delta: (d) => signed(d.maxDrawdownPct, (x) => `${x.toFixed(1)} pts`),
  },
  {
    // Decision A + E: how many trades the stop-first same-bar rule decided in each scenario.
    key: "sameBarStops",
    label: "Same-bar stops",
    value: (m) => count(m.sameBarStops),
    delta: (d) => signed(d.sameBarStops, String),
  },
];

/**
 * One matrix instead of six cards: the baseline is the first row and every scenario sits
 * under it, so "what changed" is a vertical glance down a column. Each difference is
 * printed under its value and left uncoloured on purpose. Whether a move is good depends on
 * the metric, and colouring it would be the verdict this page deliberately does not give.
 */
function ScenarioMatrix({
  baseline,
  outcomes,
}: {
  baseline: ScenarioMetrics;
  outcomes: ScenarioOutcome[];
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-left">
        <thead>
          <tr className="border-b border-outline-variant">
            <th scope="col" className="label-caps px-4 py-3 font-normal text-on-surface-variant">
              Scenario
            </th>
            {COLUMNS.map((c) => (
              <th
                key={c.key}
                scope="col"
                className="label-caps px-4 py-3 text-right font-normal text-on-surface-variant"
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr
            data-testid="stress-baseline"
            className="border-b border-outline-variant bg-surface-container"
          >
            <th scope="row" className="px-4 py-3 align-top">
              <span className="type-value font-semibold text-on-surface">Baseline</span>
              <span className="block type-meta text-on-surface-variant">
                Re-run; reproduces the stored result
              </span>
            </th>
            {COLUMNS.map((c) => (
              <td
                key={c.key}
                className="data-mono px-4 py-3 text-right align-top type-value text-on-surface"
              >
                {c.value(baseline)}
              </td>
            ))}
          </tr>
          {outcomes.map((o) => {
            const def = SCENARIOS.find((s) => s.id === o.id)!;
            return (
              <tr
                key={o.id}
                data-testid={`scenario-${def.id}`}
                data-status={o.status}
                className="border-b border-outline-variant/70 last:border-0"
              >
                <th scope="row" className="max-w-[260px] px-4 py-3 align-top font-normal">
                  <span className="type-value font-medium text-on-surface">{def.name}</span>
                  <span className="block type-meta text-on-surface-variant">{def.assumption}</span>
                </th>
                {o.status === "ran" ? (
                  COLUMNS.map((c) => (
                    <td key={c.key} className="px-4 py-3 text-right align-top">
                      <span className="data-mono block type-value text-on-surface">
                        {c.value(o.metrics)}
                      </span>
                      <span className="data-mono block type-meta text-on-surface-variant">
                        {c.delta(o.delta)}
                        <span className="sr-only"> vs baseline</span>
                      </span>
                    </td>
                  ))
                ) : (
                  <td
                    colSpan={COLUMNS.length}
                    className="px-4 py-3 align-top type-value text-on-surface-variant"
                  >
                    <span className="font-semibold text-on-surface">Unavailable.</span> {o.reason}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Each scenario's method, in the order of the matrix, as a quiet reference list. */
function MethodNotes({ outcomes }: { outcomes: ScenarioOutcome[] }) {
  return (
    <div className="divide-y divide-outline-variant/70 border-y border-outline-variant/70">
      {outcomes.map((o) => {
        const def = SCENARIOS.find((s) => s.id === o.id)!;
        return (
          <details key={o.id} className="group py-1">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-sm py-2.5 type-value text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {def.name}
              <ChevronDown
                className="h-4 w-4 shrink-0 text-on-surface-variant transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <dl className="grid gap-x-8 gap-y-2 pb-4 type-meta text-on-surface-variant md:grid-cols-[120px_minmax(0,1fr)]">
              {(
                [
                  ["Why", def.why],
                  ["How", def.how],
                  ["Unchanged", def.unchanged],
                  ["Compared", def.compared],
                  ["Limitations", def.limitations],
                ] as const
              ).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="label-caps pt-0.5 text-on-surface">{k}</dt>
                  <dd className="max-w-3xl leading-relaxed">{v}</dd>
                </div>
              ))}
            </dl>
          </details>
        );
      })}
    </div>
  );
}

function StressPage() {
  const { backtestId } = Route.useParams();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["stress-test", backtestId],
    queryFn: () => stressScenarioService.run(backtestId),
    retry: false,
  });
  usePresentationEvent(
    "stress_scenario_completed",
    data?.state === "ready" ? backtestId : undefined,
  );

  const header = (title: string, meta?: ReactNode) => (
    <PageHeader
      back={{ to: "/backtests", label: "Backtests" }}
      eyebrow="Stress scenarios"
      title={title}
      meta={meta}
    >
      <RunNav backtestId={backtestId} />
    </PageHeader>
  );

  if (isLoading) {
    return (
      <AppShell title="Stress scenarios">
        <div className="flex flex-col gap-8">
          {header("Re-running the scenarios…")}
          <div role="status" aria-live="polite">
            <span className="sr-only">Re-running the stress scenarios</span>
            <Skeleton className="h-80 rounded-lg" />
          </div>
        </div>
      </AppShell>
    );
  }
  if (isError) {
    return (
      <AppShell title="Stress scenarios">
        <div className="flex flex-col gap-8">
          {header("Stress scenarios")}
          <Callout
            tone="danger"
            role="alert"
            title="The scenarios could not run"
            action={
              <Button size="sm" variant="outline" onClick={() => void refetch()}>
                <RotateCcw className="h-4 w-4" /> Try again
              </Button>
            }
          >
            {error instanceof Error ? error.message : "The request did not come back."} Nothing here
            is a judgement on the strategy.
          </Callout>
        </div>
      </AppShell>
    );
  }
  if (!data || data.state === "missing") {
    return (
      <AppShell title="Stress scenarios">
        <EmptyState
          title="Backtest not found"
          action={
            <Button asChild>
              <Link to="/backtests">Back to backtests</Link>
            </Button>
          }
        />
      </AppShell>
    );
  }

  const b = data.backtest;
  return (
    <AppShell title="Stress scenarios">
      <div className="flex flex-col gap-8">
        {header(
          b.strategyName,
          <>
            <MetaItem mono>v{b.strategyVersion}</MetaItem>
            <MetaItem mono>{b.instrument}</MetaItem>
            <MetaItem mono>{b.timeframe}</MetaItem>
            {data.state === "ready" ? (
              <MetaItem>
                suite {data.suite.version} · engine {data.suite.engineVersion}
              </MetaItem>
            ) : null}
          </>,
        )}

        <p className="max-w-3xl type-value text-on-surface-variant">
          Each scenario re-runs the same engine on the same bars with{" "}
          <span className="text-on-surface">one assumption changed</span>. There is no overall
          score: read each row against the baseline.
        </p>

        {data.state === "ready" ? (
          <>
            {data.suite.lowSample ? (
              <Callout tone="warning" title="Small sample." className="-mt-2">
                <span data-testid="stress-low-sample">
                  The baseline has {count(data.suite.baseline.trades)} trades (fewer than 30), so
                  every difference below can come from a handful of trades.
                </span>
              </Callout>
            ) : null}
            <p className="-mt-2 max-w-3xl text-sm text-on-surface-variant">
              {sameBarSentence(
                sameBarFromCounts(data.suite.baseline.sameBarStops, data.suite.baseline.trades),
                "the baseline",
              )}{" "}
              The Same-bar stops column gives the same count for every scenario.
            </p>
            <Frame
              title="Scenario results"
              meta="value, then change vs baseline"
              bodyClassName="p-0"
            >
              <ScenarioMatrix baseline={data.suite.baseline} outcomes={data.suite.outcomes} />
            </Frame>
            <ReportSection
              id="method"
              title="Method and limitations"
              description="What each scenario changes, what it holds fixed, and what it cannot tell you."
            >
              <MethodNotes outcomes={data.suite.outcomes} />
            </ReportSection>
          </>
        ) : (
          <Callout tone="info" title="Stress scenarios are unavailable for this run.">
            <span data-testid="stress-unavailable">{data.reason}</span>
          </Callout>
        )}
        <p className="type-meta text-on-surface-variant">
          Historical simulations under the recorded assumptions — not predictions, guarantees or
          advice. A scenario changes one assumption; real conditions can change several at once.
        </p>
      </div>
    </AppShell>
  );
}
