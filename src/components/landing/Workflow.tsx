import type { ReactNode } from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { AlertCircle, Bot, Check } from "lucide-react";
import { ComparisonEquityChart, RDistributionChart } from "@/components/charts";
import { StatusPill } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import { ProductFrame, Section, SectionHeading } from "./_shared";
import {
  ADHERENCE_ROWS,
  COMPARE_ROWS,
  MONTE_CARLO,
  R_DISTRIBUTION,
  RUN_CHECKS,
  RUN_V3_EQUITY,
  RUN_V4_EQUITY,
  STAGED_RULES,
  STRESS_ROWS,
} from "./demo-data";

/**
 * The workflow — the page's main argument, as one interactive walkthrough.
 *
 * Five steps, each a real area of the product, each with copy on the left and a
 * recreated product surface on the right. This single section replaces three earlier
 * ones (a five-step "loop" of icon cards, a "showcase" of mock panels, and a "why"
 * section) that told the same story three times at three levels of detail.
 *
 * Tabs rather than five stacked blocks: the reader sees the whole sequence at once in
 * the tab strip, chooses how deep to go, and the page stays short. Radix Tabs supply the
 * ARIA tablist pattern and arrow-key navigation; every panel is server-rendered (only
 * hidden), so the content is in the document for search engines and without JS.
 *
 * Every claim in STEPS is checked against the code it describes — file references are
 * in the comments beside each one.
 */

type Step = {
  id: string;
  name: string;
  summary: string;
  title: string;
  body: string;
  points: ReadonlyArray<string>;
  visual: ReactNode;
};

const toneClass = {
  neutral: "text-on-surface",
  positive: "text-success",
  negative: "text-destructive",
} as const;

/* ── Visuals ─────────────────────────────────────────────────────────────────── */

function DefineVisual() {
  // Mirrors docs/strategy-builder-v1.md: three entry points, one staged spec, one review.
  return (
    <ProductFrame
      crumbs={["Strategies", "EMA pullback", "Review"]}
      status={<StatusPill status="draft" label="Draft" className="hidden sm:inline-flex" />}
    >
      <div
        role="presentation"
        className="mb-4 grid grid-cols-3 gap-1 rounded-lg border border-outline-variant bg-surface-container p-1 type-meta"
      >
        {["Build visually", "Describe it", "Import Pine"].map((mode, i) => (
          <span
            key={mode}
            className={cn(
              "truncate rounded-md px-2 py-1.5 text-center",
              i === 0
                ? "bg-surface-container-highest font-medium text-on-surface"
                : "text-on-surface-variant",
            )}
          >
            {mode}
          </span>
        ))}
      </div>

      <ol className="space-y-2">
        {STAGED_RULES.map((rule) => (
          <li
            key={rule.stage}
            className="flex items-start gap-3 rounded-lg border border-outline-variant bg-surface-container px-3 py-2.5"
          >
            <span className="data-mono mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-primary/60 type-meta font-semibold text-primary">
              {rule.stage}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <p className="type-meta font-semibold text-on-surface">{rule.title}</p>
                <span className="data-mono type-meta text-on-surface-variant">
                  {rule.timeframe}
                </span>
              </div>
              <p className="data-mono mt-0.5 type-meta break-words text-on-surface-variant">
                {rule.rule}
              </p>
            </div>
          </li>
        ))}
      </ol>

      <div className="mt-3 flex items-start gap-2.5 rounded-lg border border-warning/60 bg-surface-container px-3 py-2.5">
        <AlertCircle aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="min-w-0">
          <p className="type-meta font-semibold text-on-surface">Needs clarification</p>
          <p className="type-meta text-on-surface-variant">
            Setup expiry isn't stated. How many H1 bars may confluence take — or none?
          </p>
        </div>
      </div>
    </ProductFrame>
  );
}

function TestVisual() {
  return (
    <ProductFrame
      crumbs={["Backtests", "EMA pullback v4"]}
      status={<StatusPill status="complete" label="Complete" className="hidden sm:inline-flex" />}
    >
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <p className="label-caps mb-2 text-on-surface-variant">Result distribution (R)</p>
          <div aria-hidden>
            <RDistributionChart data={R_DISTRIBUTION} height={170} />
          </div>
        </div>
        <div>
          <p className="label-caps mb-1 text-on-surface-variant">Run integrity</p>
          <dl className="divide-y divide-outline-variant">
            {RUN_CHECKS.map((c) => (
              <div key={c.label} className="flex items-center justify-between gap-3 py-2">
                <dt className="flex items-center gap-2 type-meta text-on-surface-variant">
                  <Check aria-hidden className="h-3.5 w-3.5 text-success" />
                  {c.label}
                </dt>
                <dd className="data-mono type-meta text-right text-on-surface">{c.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </ProductFrame>
  );
}

function StressVisual() {
  return (
    <ProductFrame crumbs={["Backtests", "EMA pullback v4", "Stress scenarios"]}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[22rem] text-left">
          <caption className="sr-only">
            Illustrative stress scenarios: expectancy and maximum drawdown against the baseline
          </caption>
          <thead>
            <tr className="border-b border-outline-variant">
              {["Scenario", "Expectancy", "Max DD", "Δ vs base"].map((h, i) => (
                <th
                  key={h}
                  scope="col"
                  className={cn(
                    "label-caps py-2 pr-2 font-medium text-on-surface-variant",
                    i > 0 && "text-right",
                  )}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant">
            {STRESS_ROWS.map((row) => (
              <tr key={row.scenario}>
                <th scope="row" className="py-2 pr-2 type-meta font-normal text-on-surface">
                  {row.scenario}
                </th>
                <td className="data-mono py-2 pr-2 text-right type-meta text-on-surface">
                  {row.expectancy}
                </td>
                <td className="data-mono py-2 pr-2 text-right type-meta text-on-surface">
                  {row.drawdown}
                </td>
                <td className={cn("data-mono py-2 text-right type-meta", toneClass[row.tone])}>
                  {row.delta}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="label-caps mt-5 mb-2 text-on-surface-variant">
        Monte Carlo · 10,000 resampled paths
      </p>
      <dl className="grid gap-2 sm:grid-cols-3">
        {MONTE_CARLO.map((m) => (
          <div
            key={m.label}
            className="rounded-lg border border-outline-variant bg-surface-container px-3 py-2.5"
          >
            <dt className="type-meta text-on-surface-variant">{m.label}</dt>
            <dd className="data-mono mt-1 type-value font-semibold text-on-surface">{m.value}</dd>
          </div>
        ))}
      </dl>
    </ProductFrame>
  );
}

function CompareVisual() {
  return (
    <ProductFrame crumbs={["Backtests", "Compare runs"]}>
      <div className="mb-2 flex items-center gap-4 type-meta text-on-surface-variant">
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-0.5 w-4 rounded-full bg-primary" /> v4
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden className="h-0.5 w-4 rounded-full bg-secondary" /> v3
        </span>
        <span className="ml-auto">Growth, % of starting equity</span>
      </div>
      <div aria-hidden>
        <ComparisonEquityChart
          height={150}
          series={[
            { key: "v4", name: "v4", points: RUN_V4_EQUITY },
            { key: "v3", name: "v3", points: RUN_V3_EQUITY },
          ]}
        />
      </div>
      <table className="mt-3 w-full text-left">
        <caption className="sr-only">
          Illustrative metric comparison between versions 3 and 4
        </caption>
        <thead>
          <tr className="border-b border-outline-variant">
            <th scope="col" className="label-caps py-2 font-medium text-on-surface-variant">
              Metric
            </th>
            <th
              scope="col"
              className="label-caps py-2 text-right font-medium text-on-surface-variant"
            >
              v3
            </th>
            <th
              scope="col"
              className="label-caps py-2 text-right font-medium text-on-surface-variant"
            >
              v4
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-outline-variant">
          {COMPARE_ROWS.map((row) => (
            <tr key={row.metric}>
              <th scope="row" className="py-1.5 type-meta font-normal text-on-surface-variant">
                {row.metric}
              </th>
              {(["v3", "v4"] as const).map((v) => (
                <td
                  key={v}
                  className={cn(
                    "data-mono py-1.5 text-right type-meta",
                    row.better === v ? "font-semibold text-on-surface" : "text-on-surface-variant",
                  )}
                >
                  {row[v]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </ProductFrame>
  );
}

function ReviewVisual() {
  return (
    <ProductFrame crumbs={["Analytics", "Adherence"]}>
      <ul className="space-y-2">
        {ADHERENCE_ROWS.map((row) => (
          <li
            key={row.trade}
            className="rounded-lg border border-outline-variant bg-surface-container px-3 py-2.5"
          >
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 truncate type-meta text-on-surface">{row.trade}</p>
              <span
                className={cn(
                  "data-mono type-meta font-semibold",
                  row.score === 100 ? "text-success" : "text-warning",
                )}
              >
                {row.score}%
              </span>
            </div>
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-container-highest">
              <div
                className={cn(
                  "h-full rounded-full",
                  row.score === 100 ? "bg-success" : "bg-warning",
                )}
                style={{ width: `${row.score}%` }}
              />
            </div>
            <p className="mt-1.5 type-meta text-on-surface-variant">{row.note}</p>
          </li>
        ))}
      </ul>

      <div className="mt-4 flex gap-3 rounded-lg border border-outline-variant bg-surface-container-high p-3">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-container text-on-primary-container">
          <Bot aria-hidden className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <p className="label-caps text-on-surface-variant">AI Coach</p>
          <p className="mt-1 type-meta leading-relaxed text-on-surface">
            Your journalled v4 trades average 0.08R against 0.21R in the backtest. The largest
            difference is entries taken before confluence — 4 of 11 trades.
          </p>
        </div>
      </div>
    </ProductFrame>
  );
}

/* ── Steps ───────────────────────────────────────────────────────────────────── */

const STEPS: ReadonlyArray<Step> = [
  {
    // src/components/strategy/{builder,v1}, src/lib/strategy/spec, docs/strategy-builder-v1.md
    id: "define",
    name: "Define",
    summary: "Turn the idea into rules",
    title: "Write the rule once, exactly.",
    body: "Build a strategy visually, describe it in plain language, or import a Pine Script. Every path ends in the same review, where anything ambiguous becomes a question instead of a silent default.",
    points: [
      "Single-stage rules, or top-down setup → confluence → entry across timeframes",
      "Pine Script is analysed statically and never executed",
      "Confirming saves an immutable version every result is tied to",
    ],
    visual: <DefineVisual />,
  },
  {
    // src/lib/backtest (fillModel, costs, mtf, runIntegrity, manifest)
    id: "test",
    name: "Test",
    summary: "Backtest on history",
    title: "A backtest that shows its working.",
    body: "Run the version over historical crypto or forex data. Fills, costs and multi-timeframe reads are modelled conservatively, and the report states what it measured before it states a single metric.",
    points: [
      "Next-bar-open fills, with a stop assumed hit first when a bar touches both levels",
      "Fees, slippage and spread recorded with every run",
      "Higher timeframes read only from closed bars — no look-ahead",
    ],
    visual: <TestVisual />,
  },
  {
    // src/lib/stress/scenarios.ts, src/lib/analysis/montecarlo.ts
    id: "stress",
    name: "Stress",
    summary: "Find what breaks it",
    title: "See how fragile the result is.",
    body: "Re-run the same bars with one assumption changed at a time, and resample the order of trades to see the range of drawdowns and losing streaks the same edge could have produced.",
    points: [
      "Wider spreads, more slippage, late entries, missed signals, split periods",
      "Each scenario shown beside the baseline — no composite score, no verdict",
      "Monte Carlo ranges for drawdown, losing streaks and finishing down",
    ],
    visual: <StressVisual />,
  },
  {
    // src/routes/backtests.compare.tsx, src/routes/strategies.$strategyId_.dna.tsx
    id: "compare",
    name: "Compare",
    summary: "Measure each change",
    title: "Change one thing. Measure the difference.",
    body: "Compare runs side by side — metrics, equity curves, and everything that differs besides the strategy, such as data, period and costs. Strategy DNA breaks a strategy's pooled trades down by session and regime.",
    points: [
      "Metric matrix and overlaid equity curves across runs",
      "Differences in data, period and costs called out, not hidden",
      "Breakdowns by session and market regime",
    ],
    visual: <CompareVisual />,
  },
  {
    // src/routes/journal.*, src/lib/services/adherenceService.ts, src/routes/analytics.tsx,
    // src/lib/services/coachService.ts ("LLM explains, Quant Engine computes")
    id: "review",
    name: "Review",
    summary: "Hold the plan to account",
    title: "Compare the plan with how you traded it.",
    body: "Journal trades by hand, import them from a CSV, or sync them read-only from a connected account. Each trade is scored against the rules of the version you meant to trade, and the AI Coach explains your statistics in plain language.",
    points: [
      "Adherence scoring and the measured cost of rule deviations",
      "Read-only connections — FortaFlow never places, changes or closes orders",
      "The engine computes every figure; the AI only explains them",
    ],
    visual: <ReviewVisual />,
  },
];

export function Workflow() {
  return (
    <Section id="workflow" labelledBy="workflow-title">
      <SectionHeading
        id="workflow-title"
        eyebrow="Workflow"
        title="From a trading idea to evidence you can rely on."
        lead="Five steps, one versioned strategy at the centre. Every backtest, stress test and journalled trade points back at the exact definition it used."
      />

      <TabsPrimitive.Root defaultValue="define" className="mt-12">
        <TabsPrimitive.List
          aria-label="Workflow steps"
          className="-mx-5 flex snap-x scroll-px-5 overflow-x-auto border-b border-outline-variant px-5 md:mx-0 md:grid md:grid-cols-5 md:px-0"
        >
          {STEPS.map((step, i) => (
            <TabsPrimitive.Trigger
              key={step.id}
              value={step.id}
              className={cn(
                "group relative min-w-[9.5rem] shrink-0 snap-start px-1 pt-1 pb-4 text-left md:min-w-0 md:pr-4",
                "cursor-pointer rounded-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                "after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full after:bg-transparent after:transition-colors",
                "data-[state=active]:after:bg-primary hover:after:bg-outline-variant data-[state=active]:hover:after:bg-primary",
              )}
            >
              <span className="data-mono block type-meta text-on-surface-variant group-data-[state=active]:text-primary">
                {String(i + 1).padStart(2, "0")}
              </span>
              <span className="mt-1 block font-display text-base font-semibold text-on-surface-variant transition-colors group-hover:text-on-surface group-data-[state=active]:text-on-surface">
                {step.name}
              </span>
              <span className="mt-0.5 block truncate text-xs text-on-surface-variant">
                {step.summary}
              </span>
            </TabsPrimitive.Trigger>
          ))}
        </TabsPrimitive.List>

        {STEPS.map((step) => (
          <TabsPrimitive.Content
            key={step.id}
            value={step.id}
            forceMount
            className="pt-10 focus-visible:outline-none data-[state=active]:animate-rise data-[state=inactive]:hidden"
          >
            <div className="grid gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-14">
              <div className="max-w-xl">
                <h3 className="font-display text-2xl font-semibold tracking-[-0.02em] text-balance text-on-surface">
                  {step.title}
                </h3>
                <p className="mt-4 text-base leading-relaxed text-pretty text-on-surface-variant">
                  {step.body}
                </p>
                <ul className="mt-6 space-y-3">
                  {step.points.map((point) => (
                    <li key={point} className="flex gap-3 text-sm leading-relaxed text-on-surface">
                      <Check aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                      {point}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="min-w-0">{step.visual}</div>
            </div>
          </TabsPrimitive.Content>
        ))}
      </TabsPrimitive.Root>
    </Section>
  );
}
