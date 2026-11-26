import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Info, RotateCcw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { stressScenarioService } from "@/lib/services/stressScenarioService";
import { SCENARIOS, type ScenarioMetrics, type ScenarioOutcome } from "@/lib/stress/scenarios";
import { count, percent, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";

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

function MetricCells({ m, delta }: { m: ScenarioMetrics; delta?: ScenarioMetrics }) {
  const cells: [string, string, string | null][] = [
    ["Trades", count(m.trades), delta ? signed(delta.trades, String) : null],
    [
      "Net return",
      percent(m.netReturnPct, { sign: true }),
      delta ? signed(delta.netReturnPct, (x) => `${x.toFixed(2)} pts`) : null,
    ],
    [
      "Expectancy",
      rMultiple(m.expectancyR, { digits: 2 }),
      delta ? signed(delta.expectancyR, (x) => `${x.toFixed(2)}R`) : null,
    ],
    [
      "Win rate",
      percent(m.winRatePct),
      delta ? signed(delta.winRatePct, (x) => `${x.toFixed(1)} pts`) : null,
    ],
    [
      "Max drawdown",
      percent(m.maxDrawdownPct),
      delta ? signed(delta.maxDrawdownPct, (x) => `${x.toFixed(1)} pts`) : null,
    ],
  ];
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
      {cells.map(([k, v, dlt]) => (
        <div key={k}>
          <dt className="type-meta text-on-surface-variant">{k}</dt>
          <dd className="data-mono type-value text-on-surface">{v}</dd>
          {dlt !== null ? (
            <dd className="data-mono type-meta text-on-surface-variant">{dlt} vs baseline</dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

function ScenarioPanel({ outcome }: { outcome: ScenarioOutcome }) {
  const def = SCENARIOS.find((s) => s.id === outcome.id)!;
  return (
    <Panel>
      <div data-testid={`scenario-${def.id}`} data-status={outcome.status}>
        <PanelHeader title={def.name} subtitle={def.assumption} />
        <div className="mt-3">
          {outcome.status === "ran" ? (
            <MetricCells m={outcome.metrics} delta={outcome.delta} />
          ) : (
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">Unavailable.</span> {outcome.reason}
            </p>
          )}
        </div>
        <details className="mt-3 border-t border-outline-variant pt-3">
          <summary className="cursor-pointer type-meta text-on-surface-variant">
            Method and limitations
          </summary>
          <dl className="mt-2 grid gap-1.5 type-meta text-on-surface-variant">
            {(
              [
                ["Why", def.why],
                ["How", def.how],
                ["Unchanged", def.unchanged],
                ["Compared", def.compared],
                ["Limitations", def.limitations],
              ] as const
            ).map(([k, v]) => (
              <div key={k}>
                <dt className="inline font-semibold text-on-surface">{k}: </dt>
                <dd className="inline">{v}</dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
    </Panel>
  );
}

function StressPage() {
  const { backtestId } = Route.useParams();
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["stress-test", backtestId],
    queryFn: () => stressScenarioService.run(backtestId),
    retry: false,
  });

  const back = (
    <Link
      to="/backtests/$backtestId"
      params={{ backtestId }}
      className="inline-flex items-center gap-2 type-value text-on-surface-variant transition-colors hover:text-on-surface"
    >
      <ArrowLeft className="h-4 w-4" /> Back to the backtest
    </Link>
  );

  if (isLoading) {
    return (
      <AppShell title="Stress scenarios">
        <div role="status" aria-live="polite">
          <span className="sr-only">Re-running the stress scenarios</span>
          <Skeleton className="h-96 rounded-lg" />
        </div>
      </AppShell>
    );
  }
  if (isError) {
    return (
      <AppShell title="Stress scenarios">
        <div className="flex flex-col gap-6">
          {back}
          <Panel className="border-destructive">
            <h2 className="type-section-title text-on-surface">The scenarios could not run</h2>
            <p className="mt-2 type-value text-on-surface-variant">
              {error instanceof Error ? error.message : "The request did not come back."} Nothing
              here is a judgement on the strategy.
            </p>
            <Button className="mt-4" onClick={() => void refetch()}>
              <RotateCcw className="h-4 w-4" /> Try again
            </Button>
          </Panel>
        </div>
      </AppShell>
    );
  }
  if (!data || data.state === "missing") {
    return (
      <AppShell title="Stress scenarios">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Backtest not found</h2>
          <Button asChild className="mt-6">
            <Link to="/backtests">Back to backtests</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const b = data.backtest;
  return (
    <AppShell title="Stress scenarios">
      <div className="flex flex-col gap-6">
        {back}
        <Panel>
          <PanelHeader
            title={`${b.strategyName} v${b.strategyVersion} · ${b.instrument} · ${b.timeframe}`}
            subtitle="Each scenario re-runs the same engine on the same bars with one assumption changed. There is no overall score: compare each scenario with the baseline."
          />
          {data.state === "ready" ? (
            <div className="mt-4" data-testid="stress-baseline">
              <p className="mb-2 label-caps text-on-surface-variant">
                Baseline (re-run, reproduces the stored result) · suite {data.suite.version} ·
                engine {data.suite.engineVersion}
              </p>
              <MetricCells m={data.suite.baseline} />
              {data.suite.lowSample ? (
                <p
                  className="mt-3 rounded-md border border-warning p-3 type-meta text-on-surface-variant"
                  data-testid="stress-low-sample"
                >
                  <span className="font-semibold text-on-surface">Small sample.</span> The baseline
                  has {count(data.suite.baseline.trades)} trades (fewer than 30), so every
                  difference below can come from a handful of trades.
                </p>
              ) : null}
            </div>
          ) : (
            <p
              data-testid="stress-unavailable"
              className="mt-4 flex items-start gap-2 type-value text-on-surface-variant"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <span className="font-semibold text-on-surface">
                  Stress scenarios are unavailable for this run.
                </span>{" "}
                {data.reason}
              </span>
            </p>
          )}
        </Panel>
        {data.state === "ready" ? (
          <div className={cn("grid gap-6 xl:grid-cols-2")}>
            {data.suite.outcomes.map((o) => (
              <ScenarioPanel key={o.id} outcome={o} />
            ))}
          </div>
        ) : null}
        <p className="type-meta text-on-surface-variant">
          Historical simulations under the recorded assumptions — not predictions, guarantees or
          advice. A scenario changes one assumption; real conditions can change several at once.
        </p>
      </div>
    </AppShell>
  );
}
