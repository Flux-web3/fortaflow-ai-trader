import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { RotateCcw, Scale, Trophy } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, EmptyState, Frame, PageHeader } from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ComparisonEquityChart } from "@/components/charts";
import { comparisonColors } from "@/components/charts/chrome";
import { backtestService, comparisonService } from "@/lib/services";
import { count, percent, ratio, rMultiple, shortDate, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Backtest } from "@/lib/types";
import { costsDiffer } from "@/lib/backtest/costs";
import { assumptionDifferences } from "@/lib/backtest/manifest";
import { compareSearchSchema, parseCompareIds } from "@/lib/validation/routeSearch";

/**
 * What differs between two runs besides the strategy (FFB-010): costs, sizing currency,
 * fill model, engine, input data. A result difference may come from any of these, so it is
 * stated before the ranking rather than left to be read as a strategy difference.
 */
function assumptionDiff(base: Backtest, other: Backtest): string[] {
  const a = base.diagnostics;
  const b = other.diagnostics;
  const out = new Set<string>();
  if (costsDiffer(a?.costModel, b?.costModel)) {
    const items = (b?.costModel?.items ?? []).map((item) => {
      const was = a?.costModel?.items.find((x) => x.key === item.key);
      return was && was.value !== item.value
        ? `${item.key} ${was.display} → ${item.display}`
        : null;
    });
    const detail = items.filter(Boolean).join(", ");
    out.add(detail ? `costs (${detail})` : "costs (one run has no cost record)");
  }
  for (const d of assumptionDifferences(a?.manifest, b?.manifest)) {
    if (d !== "strategy version") out.add(d);
  }
  if (base.instrument !== other.instrument) out.add("instrument");
  if (base.timeframe !== other.timeframe) out.add("timeframe");
  if (base.periodStart !== other.periodStart || base.periodEnd !== other.periodEnd)
    out.add("test window");
  return [...out];
}

export const Route = createFileRoute("/backtests/compare")({
  head: () => ({
    meta: [
      { title: "Compare Backtests — FortaFlow" },
      {
        name: "description",
        content:
          "Put two or three strategy runs side by side: overlaid equity curves, a full metric matrix including risk-adjusted ratios, and a ranking that shows its own working.",
      },
      { property: "og:title", content: "Compare Backtests — FortaFlow" },
      {
        property: "og:description",
        content:
          "Side-by-side strategy comparison with overlaid equity curves and a metric matrix.",
      },
    ],
  }),
  validateSearch: compareSearchSchema,
  component: CompareBacktests,
});

const MAX = 3;

/**
 * Below this a run's metrics describe a sample rather than a strategy. Same floor as
 * lib/backtest/summary.ts, so the caution here agrees with the wording on the run itself.
 */
const MEANINGFUL_SAMPLE = 30;

type Row = {
  label: string;
  value: (b: Backtest) => string;
  best?: (values: number[]) => number;
  num?: (b: Backtest) => number;
  higherIsBetter?: boolean;
  /**
   * Set only on rows that are signed P&L, where green and red are the meaning of the number
   * rather than decoration. Max drawdown is deliberately not one of these: it is a positive
   * magnitude, so toneFor() would paint every fall green.
   */
  signed?: boolean;
};

const rows: Row[] = [
  {
    label: "Net return",
    value: (b) => percent(b.metrics.netReturnPct, { sign: true }),
    num: (b) => b.metrics.netReturnPct,
    higherIsBetter: true,
    signed: true,
  },
  {
    // Dimensionless: gross win over gross loss. ratio() also prints the zero-gross-loss
    // case as ∞ rather than the literal Infinity that toFixed(2) returns for it.
    label: "Profit factor",
    value: (b) => ratio(b.metrics.profitFactor),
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
    signed: true,
  },
  {
    // Expectancy is carried in R by lib/backtest/metrics.ts, not in account currency. This
    // row rendered it through currency(), which stamped a dollar sign on an R-multiple —
    // $0.24 and +0.24R are different quantities, and the matrix compares runs across
    // instruments and account sizes where only the R figure is comparable at all.
    label: "Expectancy",
    value: (b) => `${b.metrics.expectancy > 0 ? "+" : ""}${ratio(b.metrics.expectancy)}R`,
    num: (b) => b.metrics.expectancy,
    higherIsBetter: true,
    signed: true,
  },
  {
    label: "Max drawdown",
    value: (b) => percent(b.metrics.maxDrawdownPct),
    num: (b) => b.metrics.maxDrawdownPct,
    // Lower is better. This read `true` and so highlighted the deepest drawdown in
    // the row as the best value — maxDrawdownPct is a positive magnitude, not a
    // negative one, so the larger number is the worse outcome.
    higherIsBetter: false,
  },
  {
    label: "CAGR",
    value: (b) => percent(b.metrics.cagr, { sign: true }),
    num: (b) => b.metrics.cagr,
    higherIsBetter: true,
    signed: true,
  },
  {
    label: "Sharpe",
    value: (b) => ratio(b.metrics.sharpe),
    num: (b) => b.metrics.sharpe,
    higherIsBetter: true,
  },
  {
    label: "Sortino",
    value: (b) => ratio(b.metrics.sortino),
    num: (b) => b.metrics.sortino,
    higherIsBetter: true,
  },
  {
    label: "Calmar",
    value: (b) => ratio(b.metrics.calmar),
    num: (b) => b.metrics.calmar,
    higherIsBetter: true,
  },
  {
    label: "Risk / reward",
    value: (b) => `1 : ${ratio(b.metrics.riskReward)}`,
    num: (b) => b.metrics.riskReward,
    higherIsBetter: true,
  },
  {
    label: "Max losing streak",
    value: (b) => count(b.metrics.maxLosingStreak),
    num: (b) => b.metrics.maxLosingStreak,
    higherIsBetter: false,
  },
  { label: "Total trades", value: (b) => count(b.metrics.totalTrades) },
  // Comparing a run that tested every rule against one that silently dropped two of
  // them is comparing two different strategies. The count belongs in the matrix for
  // the same reason the period does.
  {
    label: "Rules not tested",
    value: (b) => (b.diagnostics ? count(b.diagnostics.skippedConditions.length) : "not recorded"),
  },
  { label: "Period", value: (b) => `${shortDate(b.periodStart)} – ${shortDate(b.periodEnd)}` },
  { label: "Price source", value: (b) => b.diagnostics?.sourceLabel ?? "not recorded" },
];

function CompareBacktests() {
  const {
    data: all,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["backtests"],
    queryFn: () => backtestService.list(),
  });
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });

  /*
   * The URL is the selection. `?ids=` names the runs explicitly (a shared link, the
   * stored-run e2e); with none, the two newest runs are shown, as before. Ids that are not
   * among this trader's runs are dropped and counted, never silently replaced by others.
   */
  const requested = parseCompareIds(search.ids, MAX);
  const known = all ? requested.filter((id) => all.some((b) => b.id === id)) : requested;
  const missing = all ? requested.length - known.length : 0;
  const ids = known.length ? known : (all ?? []).slice(0, 2).map((b) => b.id);
  const runs = (all ?? []).filter((b) => ids.includes(b.id));
  const thinRuns = runs.filter((b) => b.metrics.totalTrades < MEANINGFUL_SAMPLE);

  const {
    data: verdict,
    isError: verdictFailed,
    refetch: refetchVerdict,
  } = useQuery({
    queryKey: ["comparison-verdict", ids.join(",")],
    queryFn: () => comparisonService.verdict(ids),
    enabled: runs.length >= 2,
  });

  function toggle(id: string) {
    const next = ids.includes(id)
      ? ids.length > 1
        ? ids.filter((x) => x !== id)
        : ids
      : ids.length >= MAX
        ? [...ids.slice(1), id]
        : [...ids, id];
    // replace: picking runs is refining one view, not a trail of pages for Back to walk.
    void navigate({ search: { ids: next.join(",") }, replace: true });
  }

  return (
    <AppShell title="Compare runs">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/backtests", label: "Backtests" }}
          eyebrow="Compare"
          title="Compare backtests"
          meta={
            <span>
              Pick up to {MAX} runs. Curves are normalised to percentage growth so different account
              sizes compare fairly.
            </span>
          }
        />

        {isError ? (
          // The list is what populates the picker, so a failed fetch used to leave an empty
          // chip row and a "select at least two runs" prompt — the page blaming the trader
          // for a request that never landed.
          <Callout
            tone="danger"
            role="alert"
            title="Could not load your backtests"
            action={
              <Button size="sm" variant="outline" onClick={() => void refetch()}>
                <RotateCcw className="h-4 w-4" /> Try again
              </Button>
            }
          >
            The list of runs did not come back, so there is nothing to pick from. Your backtests are
            unaffected — this is the page failing to fetch them.
          </Callout>
        ) : isLoading ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading your backtests</span>
            <Skeleton className="h-96 rounded-lg" />
          </div>
        ) : (
          <div className="grid items-start gap-8 xl:grid-cols-[280px_minmax(0,1fr)]">
            {/* The selector doubles as the legend: a selected run carries its series colour,
                so the list beside the chart says which line is which. */}
            <aside className="flex flex-col gap-3 xl:sticky xl:top-20">
              <div className="flex items-baseline justify-between">
                <p className="label-caps text-on-surface">Runs</p>
                <p className="type-meta text-on-surface-variant">
                  {runs.length} of {MAX} selected
                </p>
              </div>
              <div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto pr-1">
                {(all ?? []).map((b) => {
                  const active = ids.includes(b.id);
                  const colorIndex = ids.indexOf(b.id);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => toggle(b.id)}
                      aria-pressed={active}
                      /* Selection is a raised surface, heavier weight and the primary border.
                         bg-primary/10 barely registered as a surface against the canvas, and
                         the dot beside the label already carries the series colour. */
                      className={cn(
                        "flex w-full items-start gap-3 rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-outline bg-surface-container-high"
                          : "border-transparent hover:bg-surface-container",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "mt-1 h-2.5 w-2.5 shrink-0 rounded-full",
                          !active && "border border-outline",
                        )}
                        style={
                          active
                            ? {
                                backgroundColor:
                                  comparisonColors[colorIndex % comparisonColors.length],
                              }
                            : undefined
                        }
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block truncate type-value",
                            active ? "font-semibold text-on-surface" : "text-on-surface-variant",
                          )}
                        >
                          {b.strategyName}
                        </span>
                        <span className="data-mono block truncate type-meta text-on-surface-variant">
                          v{b.strategyVersion} · {b.instrument} · {b.timeframe} ·{" "}
                          {percent(b.metrics.netReturnPct, { sign: true })}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </aside>

            <div className="flex min-w-0 flex-col gap-8">
              {missing > 0 ? (
                <Callout tone="warning" role="status" title="Part of this link was not found">
                  {missing === 1
                    ? "One run named in the link is not among your backtests"
                    : `${missing} runs named in the link are not among your backtests`}
                  {known.length
                    ? ", so it is left out of the comparison."
                    : ", so your two newest runs are shown instead."}
                </Callout>
              ) : null}
              {runs.length < 2 ? (
                <EmptyState
                  icon={<Scale className="h-5 w-5" />}
                  title="Select at least two runs"
                  action={
                    <Button asChild size="sm" variant="outline">
                      <Link to="/backtests/new">Run a backtest</Link>
                    </Button>
                  }
                >
                  Comparison needs two or more completed backtests. Choose them from the list.
                </EmptyState>
              ) : (
                <>
                  {/*
                  Ranking two thin runs against each other is the most misleading thing this
                  page can do: the gap between a 14-trade run and an 11-trade run is noise,
                  and the matrix presents it in the same type as a gap between two long ones.
                  Named runs rather than a count, because the reader has to know which.
                */}
                  {thinRuns.length ? (
                    <Callout tone="warning">
                      <p>
                        <span className="font-semibold text-on-surface">
                          {thinRuns.length === 1
                            ? `${thinRuns[0]?.strategyName} has too few trades to compare on.`
                            : `${thinRuns.length} of these runs have too few trades to compare on.`}
                        </span>{" "}
                        {thinRuns
                          .map(
                            (b) =>
                              `${b.strategyName} v${b.strategyVersion}: ${count(b.metrics.totalTrades)}`,
                          )
                          .join(" · ")}{" "}
                        {thinRuns.length === 1 ? "trade" : "trades"}. Under {MEANINGFUL_SAMPLE}{" "}
                        trades the metrics move too much on a single result for a difference between
                        runs to mean anything, so treat the ranking below as provisional whichever
                        way it falls.
                      </p>
                    </Callout>
                  ) : null}

                  {runs.length > 1 ? (
                    <Frame
                      title="What differs besides the strategy"
                      meta={`compared with ${runs[0]!.strategyName} v${runs[0]!.strategyVersion}`}
                    >
                      <ul className="flex flex-col gap-1.5" data-testid="assumption-differences">
                        {runs.slice(1).map((b) => {
                          const diffs = assumptionDiff(runs[0]!, b);
                          return (
                            <li key={b.id} className="type-value text-on-surface-variant">
                              <span className="font-semibold text-on-surface">
                                {b.strategyName} v{b.strategyVersion}:
                              </span>{" "}
                              {diffs.length
                                ? `differs in ${diffs.join("; ")}. Part of any difference in results may come from these, not from the strategy.`
                                : "same costs, sizing, fill model, engine and input data — differences in results come from the strategy."}
                            </li>
                          );
                        })}
                      </ul>
                    </Frame>
                  ) : null}

                  <Frame title="Equity curves" meta="% growth from each run's start">
                    <div>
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
                          className="flex items-center gap-2 type-meta text-on-surface-variant"
                        >
                          <span
                            className="h-2 w-2 rounded-full"
                            style={{
                              backgroundColor: comparisonColors[i % comparisonColors.length],
                            }}
                          />
                          {b.strategyName} v{b.strategyVersion}
                        </span>
                      ))}
                    </div>
                  </Frame>

                  {verdictFailed ? (
                    // The matrix below still renders — the metrics came with the list. Only the
                    // ranking is missing, so say that rather than silently dropping the panel and
                    // leaving the reader to wonder whether these runs simply tied.
                    <Callout
                      tone="danger"
                      title="The ranking did not load."
                      action={
                        <Button size="sm" variant="outline" onClick={() => void refetchVerdict()}>
                          <RotateCcw className="h-4 w-4" /> Try again
                        </Button>
                      }
                    >
                      The metric matrix below is unaffected — it comes from the runs themselves — so
                      you can still compare the figures directly.
                    </Callout>
                  ) : verdict ? (
                    /* Emphasis is a surface step plus the border. The /5 washes this replaced
                     were passed to Panel in className, where twMerge resolved them against
                     Panel's own bg-surface-container and dropped the real surface. */
                    <section
                      aria-label="Ranking"
                      className={cn(
                        "border-l-2 pl-4",
                        verdict.provisional ? "border-warning" : "border-primary",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <Scale
                          className={cn(
                            "h-4 w-4 shrink-0",
                            verdict.provisional ? "text-warning" : "text-on-surface-variant",
                          )}
                        />
                        {/*
                        "Ranking" and not "AI verdict": comparisonService.score is a
                        weighted sum of this run's own metrics, and calling arithmetic a
                        verdict invites more trust than a weighting nobody agreed on
                        deserves.
                      */}
                        <span
                          className={cn(
                            "label-caps",
                            verdict.provisional ? "text-warning" : "text-on-surface-variant",
                          )}
                        >
                          {verdict.provisional ? "Provisional ranking" : "Ranking"}
                        </span>
                      </div>
                      <h3 className="mt-3 type-section-title text-on-surface">
                        {verdict.headline}
                      </h3>
                      <p className="mt-2 max-w-4xl type-value text-on-surface-variant">
                        {verdict.body}
                      </p>
                      <ul className="mt-4 flex flex-col gap-1.5">
                        {verdict.notes.map((note) => (
                          <li key={note} className="type-meta text-on-surface-variant">
                            · {note}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}

                  <Frame
                    title="Metric matrix"
                    meta="best value in each row is highlighted"
                    bodyClassName="p-0"
                  >
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[720px] text-left">
                        <thead>
                          <tr className="border-b border-outline-variant">
                            <th className="label-caps px-5 py-3 text-on-surface-variant">Metric</th>
                            {runs.map((b, i) => (
                              <th key={b.id} className="px-5 py-3">
                                <div className="flex items-center gap-2">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{
                                      backgroundColor:
                                        comparisonColors[i % comparisonColors.length],
                                    }}
                                  />
                                  <Link
                                    to="/backtests/$backtestId"
                                    params={{ backtestId: b.id }}
                                    className="max-w-[200px] truncate type-value font-medium text-on-surface underline-offset-2 hover:underline"
                                  >
                                    {b.strategyName}
                                  </Link>
                                  {verdict?.winnerId === b.id ? (
                                    <>
                                      <Trophy
                                        className="h-3.5 w-3.5 shrink-0 text-warning"
                                        aria-hidden="true"
                                      />
                                      <span className="sr-only">Ranked first</span>
                                    </>
                                  ) : null}
                                </div>
                                <span className="data-mono type-meta text-on-surface-variant">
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
                                /* Hover goes to -highest rather than -high: --surface-raised on
                                 the header is an alias of -high, so a hovered first row would
                                 otherwise sit at exactly the header's luminance. */
                                className="border-b border-outline-variant transition-colors last:border-0 hover:bg-surface-container-highest"
                              >
                                <td className="whitespace-nowrap px-5 py-3 type-value text-on-surface-variant">
                                  {row.label}
                                </td>
                                {runs.map((b, i) => {
                                  const isBest =
                                    bestValue !== null && row.num
                                      ? row.num(b) === bestValue
                                      : false;
                                  return (
                                    /*
                                    "Best" is marked by weight and the word, not by the mint that
                                    means profit elsewhere. This row can be Max drawdown, where
                                    the best value is still a loss — painting the shallowest
                                    drawdown green said "this number is a gain" about a fall.
                                  */
                                    <td
                                      key={b.id}
                                      className={cn(
                                        "data-mono whitespace-nowrap px-5 py-3 type-value tabular-nums",
                                        row.signed && row.num
                                          ? toneFor(row.num(b))
                                          : "text-on-surface",
                                        isBest && "font-semibold",
                                      )}
                                    >
                                      {row.value(b)}
                                      {isBest ? (
                                        <span className="ml-1.5 label-caps text-on-surface-variant">
                                          best
                                        </span>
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
                  </Frame>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
