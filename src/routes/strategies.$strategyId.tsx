import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  ArrowLeft,
  PlayCircle,
  Bell,
  Network,
  Pencil,
  RotateCcw,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import type { MetricTone } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { LogicTree } from "@/components/strategy/LogicTree";
import { ConditionBuilder } from "@/components/strategy/ConditionBuilder";
import { StrategyActions } from "@/components/strategy/StrategyActions";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Progress } from "@/components/ui/progress";
import { strategyService, backtestService, dnaService } from "@/lib/services";
import { count, percent, ratio, shortDate, rMultiple, toneFor } from "@/lib/format";
import { phraseActionKind, sameConditions } from "@/lib/strategy";
import { Skeleton } from "@/components/ui/skeleton";
import type { Strategy, StrategyCondition } from "@/lib/types";
import { StaleVersionError } from "@/lib/services/strategyService";
import { toast } from "sonner";
import { VersionConfirmation } from "@/components/strategy/builder/VersionConfirmation";
import { describeSpec } from "@/lib/strategy/spec/describe";
import { currentVersionRow } from "@/lib/strategy/versionLabel";

/*
 * `actionKindLabel` used to live here. It is now `phraseActionKind` in
 * `src/lib/strategy/ruleLanguage.ts`, beside the operator and join wording, because all
 * three answer the same question — how a stored token is said to a trader — and a route
 * file is the wrong owner for domain vocabulary that more than one screen needs.
 */

/**
 * Below this many trades the tiles above describe a sample rather than a strategy.
 *
 * 30 is the floor `src/lib/backtest/summary.ts` and every backtest route already use for
 * the same judgement, so this page and the runs it links to agree.
 */
const MEANINGFUL_SAMPLE = 30;

/**
 * `toneFor` for a `MetricCard`, whose `tone` prop is an enum rather than a class name.
 *
 * The branching is deliberately identical to `toneFor`'s — strictly greater, strictly less,
 * and flat falls through to neutral. The `>= 0` this replaces painted a flat 0.00 green,
 * claiming a gain from a figure that is neither: an expectancy of exactly zero is a
 * break-even strategy, and green is a wrong answer rather than a rounding of one.
 */
const metricTone = (value: number): MetricTone =>
  value > 0 ? "positive" : value < 0 ? "negative" : "neutral";

/** The id of the strategy's current version row, or null when none is on file. */
function currentVersionId(strategy: Strategy): string | null {
  // By label under the one rule (versionLabel.ts). No single current row -> null, which
  // the save RPC accepts only for a strategy with no version on file at all.
  const current = currentVersionRow(strategy);
  return current.ok ? (current.row.id ?? null) : null;
}

/** Rules being edited on this page, before the save that turns them into a version. */
type RuleDraft = {
  entry: StrategyCondition[];
  exit: StrategyCondition[];
  summary: string;
  /** The version row these edits started from (migration 0023's stale check). */
  baseVersionId: string | null;
  /** Idempotency key: the same for a retry of an unchanged draft, new after any change. */
  requestId: string;
};

/**
 * A change summary for a save that did not name one.
 *
 * The history row is the only human-readable record of why a version exists, so an empty
 * one makes the list below useless. Requiring the field would be the obvious fix and the
 * wrong one — it puts a text box between a trader and work they have already done. This
 * says less than they would have, and it is still true.
 *
 * The final branch covers "only the entry rules changed". It also catches "neither
 * changed", which cannot arrive here: Save is disabled while the draft matches the saved
 * rules, precisely so a version that changed nothing never reaches the history.
 */
function describeRuleEdit(
  before: { entryConditions: StrategyCondition[]; exitConditions: StrategyCondition[] },
  after: RuleDraft,
): string {
  const entryChanged = !sameConditions(before.entryConditions, after.entry);
  const exitChanged = !sameConditions(before.exitConditions, after.exit);
  if (entryChanged && exitChanged) return "Edited the entry and exit rules";
  if (exitChanged) return "Edited the exit rules";
  return "Edited the entry rules";
}

export const Route = createFileRoute("/strategies/$strategyId")({
  head: () => ({
    meta: [
      { title: "Strategy detail — FortaFlow" },
      {
        name: "description",
        content:
          "Full structured logic, risk rules, version history, backtests and AI strategy DNA for a single trading strategy.",
      },
      { property: "og:title", content: "Strategy detail — FortaFlow" },
      { property: "og:description", content: "Structured logic, risk rules and strategy DNA." },
    ],
  }),
  component: StrategyDetail,
});

function StrategyDetail() {
  const { strategyId } = Route.useParams();
  const navigate = useNavigate();
  const {
    data: strategy,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
  });
  const {
    data: dna,
    isError: dnaFailed,
    refetch: refetchDna,
  } = useQuery({
    queryKey: ["strategy-dna", strategyId],
    // React Query treats `undefined` as an error, and `summary` returns undefined for a
    // strategy that has never been run — every newly built strategy. Null is "no DNA yet".
    queryFn: async () => (await dnaService.summary(strategyId)) ?? null,
  });
  const {
    data: backtests,
    isError: backtestsFailed,
    refetch: refetchBacktests,
  } = useQuery({
    queryKey: ["backtests", strategyId],
    queryFn: () => backtestService.list(strategyId),
  });

  const queryClient = useQueryClient();
  /** The rules being edited, or null while the Logic tab is read-only. */
  const [editing, setEditing] = useState<RuleDraft | null>(null);
  /**
   * The version just written, kept so the page can offer the run that makes it comparable.
   *
   * Held in state rather than read back off `strategy.version`, because the point of the
   * banner is the *pair*: the version just saved and the one before it, which is what makes
   * two backtests worth putting side by side. Both are taken from the row the save returned,
   * so they are a matched pair even while the refetch is still in flight.
   */
  const [saved, setSaved] = useState<{ version: string; previous?: string } | null>(null);
  /** A save refused because the strategy changed since editing began (PT409). */
  const [conflict, setConflict] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (draft: RuleDraft) =>
      strategyService.saveVersion(
        strategyId,
        { entryConditions: draft.entry, exitConditions: draft.exit },
        draft.summary,
        { expectedVersionId: draft.baseVersionId, requestId: draft.requestId },
      ),
    onSuccess: async (updated) => {
      setEditing(null);
      // The version this one was edited from, by its recorded parent — not by position.
      const savedRow = currentVersionRow(updated);
      const parentId = savedRow.ok ? savedRow.row.parentVersionId : undefined;
      const previous = parentId
        ? updated.versions.find((v) => v.id === parentId)?.version
        : undefined;
      setSaved({ version: updated.version, ...(previous ? { previous } : {}) });
      toast.success(`Saved as v${updated.version}`);
      /*
       * Two keys, and deliberately not four. The detail key carries the version history
       * with it — `strategyService.get` embeds `strategy_versions`, so there is no
       * separate history query to refresh. The library list is keyed by its search text
       * and status filter, so only the prefix matches every cached variant of it.
       *
       * `["backtests", strategyId]` is left alone on purpose: a new version does not
       * change a single past result, which is the whole reason this saves a version
       * instead of overwriting one. Invalidating it would imply otherwise.
       */
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["strategy", strategyId] }),
        queryClient.invalidateQueries({ queryKey: ["strategies"] }),
      ]);
    },
    onError: async (error) => {
      if (error instanceof StaleVersionError) {
        // Not merged, not retried: reload the current version and let the trader decide.
        setConflict(error.message);
        await queryClient.invalidateQueries({ queryKey: ["strategy", strategyId] });
        return;
      }
      toast.error(error instanceof Error ? error.message : "Could not save the new version");
    },
  });

  if (isLoading) {
    return (
      <AppShell title="Strategy">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  // A failed request and a strategy that does not exist are different facts, and this page
  // rendered the second for both. A trader told "not found" after a dropped connection goes
  // and builds a second copy of a strategy that is still sitting in their library.
  if (isError) {
    return (
      <AppShell title="Strategy">
        <Panel className="border-destructive py-16 text-center">
          <h2 className="type-section-title text-on-surface">Could not load this strategy</h2>
          <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
            The request for this strategy did not come back. Its rules and its version history are
            unaffected — this is the page failing to fetch them, not the definition being lost.
          </p>
          <Button className="mt-6" onClick={() => void refetch()}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        </Panel>
      </AppShell>
    );
  }

  if (!strategy) {
    return (
      <AppShell title="Strategy">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Strategy not found</h2>
          <Button asChild className="mt-6">
            <Link to="/strategies">Back to library</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  /*
   * With no trades, every derived figure is a division by zero dressed up as a result: a
   * win rate of 0.0% and a profit factor of 0.00 both read as "this strategy loses", when
   * what is true is that it has not been run. An em dash says that and nothing more.
   */
  const hasTrades = strategy.stats.trades > 0;

  /*
   * Whether the draft differs from the rules on file.
   *
   * Compared canonically rather than by `JSON.stringify` — see `sameConditions` in
   * `src/lib/strategy/conditionEquality.ts` for why the obvious version reports an edit that
   * has been undone as an outstanding change.
   */
  const dirty = editing
    ? !sameConditions(editing.entry, strategy.entryConditions) ||
      !sameConditions(editing.exit, strategy.exitConditions)
    : false;

  return (
    <AppShell
      title={strategy.name}
      action={
        <Button asChild size="sm" className="hidden md:inline-flex">
          <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
            <PlayCircle className="h-4 w-4" /> Backtest
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies"
          className="inline-flex items-center gap-2 type-value text-on-surface-variant hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="type-page-title text-on-surface">{strategy.name}</h2>
                <StatusPill status={strategy.status} />
              </div>
              <p className="data-mono mt-2 type-meta text-on-surface-variant">
                {strategy.market} · {strategy.instruments.join(", ")} · {strategy.timeframe} ·{" "}
                {strategy.sessions.join(", ")} · v{strategy.version}
              </p>
              <p className="mt-3 max-w-2xl type-value text-on-surface-variant">
                {strategy.description}
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {strategy.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full border border-outline-variant bg-surface-container-high px-2.5 py-1 type-meta text-on-surface-variant"
                  >
                    #{tag}
                  </span>
                ))}
              </div>
            </div>
            {/*
              The menu is the only control here that is NOT hidden on a phone, and that
              is deliberate. Every other affordance on this header — Backtest in the app
              bar, Create alert beside it — is `md:` and up, which left a phone with no
              way to delete, duplicate or re-file a strategy at all. The menu carries all
              of those in 32 pixels, so on a narrow screen it is the whole toolbar.
            */}
            <div className="flex shrink-0 items-start gap-2">
              <Button asChild variant="outline" size="sm" className="hidden md:inline-flex">
                <Link to="/alerts/new" search={{ strategyId: strategy.id }}>
                  <Bell className="h-4 w-4" /> Create alert
                </Link>
              </Button>
              <StrategyActions
                strategy={strategy}
                context="detail"
                // The page is rendering a strategy that no longer exists and its own
                // query is about to resolve to nothing, so it leaves rather than
                // showing a "not found" for a row the trader just deleted on purpose.
                onDeleted={() => void navigate({ to: "/strategies" })}
              />
            </div>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
          <MetricCard label="Trades" value={count(strategy.stats.trades)} />
          <MetricCard label="Win rate" value={hasTrades ? percent(strategy.stats.winRate) : "—"} />
          <MetricCard
            label="Profit factor"
            value={hasTrades ? ratio(strategy.stats.profitFactor) : "—"}
          />
          <MetricCard
            label="Net return"
            value={hasTrades ? percent(strategy.stats.netReturnPct, { sign: true }) : "—"}
            tone={hasTrades ? metricTone(strategy.stats.netReturnPct) : "neutral"}
          />
          {/*
            Two decimals, not the shared helper's one-decimal default. Expectancy in R is
            an average and lives in the 0.0x–0.5x band, where one decimal prints +0.16R and
            +0.24R as the same "+0.2R" — collapsing the exact difference the figure is read
            for. `src/lib/format.ts` names this call site as the one still unaligned with
            the backtest pages; it is aligned now.
          */}
          <MetricCard
            label="Expectancy"
            value={hasTrades ? rMultiple(strategy.stats.expectancyR, { digits: 2 }) : "—"}
            tone={hasTrades ? metricTone(strategy.stats.expectancyR) : "neutral"}
          />
        </div>

        {/*
          The five tiles above are arithmetic on `stats.trades` results and say nothing
          about how many that is. Stated here rather than left to the reader, because a
          profit factor over nine trades and one over four hundred render identically. The
          icon is decorative — the sentence carries it, so this survives greyscale.
        */}
        {hasTrades && strategy.stats.trades < MEANINGFUL_SAMPLE ? (
          <div className="flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">
                {count(strategy.stats.trades)} {strategy.stats.trades === 1 ? "trade" : "trades"} is
                too small a sample to judge these figures on.
              </span>{" "}
              Around {MEANINGFUL_SAMPLE} trades is where they start to describe the rules rather
              than the sample. Backtest a longer period or a second instrument before changing how
              you trade.
            </p>
          </div>
        ) : null}

        {conflict ? (
          <div
            role="alert"
            data-testid="version-conflict"
            className="flex flex-col gap-2 rounded-lg border border-warning bg-surface-container-high p-4"
          >
            <p className="type-value text-on-surface">
              <span className="font-semibold">
                Not saved — this strategy changed while you were editing.
              </span>{" "}
              {conflict}
            </p>
            <p className="type-meta text-on-surface-variant">
              It is now at v{strategy.version}. Nothing was merged or overwritten.
            </p>
            <div className="flex flex-wrap gap-2">
              {editing ? (
                <Button
                  size="sm"
                  onClick={() => {
                    // An explicit choice: the same edit, now based on the current version.
                    setEditing({
                      ...editing,
                      baseVersionId: currentVersionId(strategy),
                      requestId: crypto.randomUUID(),
                    });
                    setConflict(null);
                  }}
                >
                  Re-apply my edit to v{strategy.version}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setEditing(null);
                  setConflict(null);
                }}
              >
                Discard my edit
              </Button>
            </div>
          </div>
        ) : null}

        <VersionConfirmation strategy={strategy} />

        <Tabs defaultValue="logic">
          <TabsList>
            <TabsTrigger value="logic">Logic</TabsTrigger>
            <TabsTrigger value="risk">Risk</TabsTrigger>
            <TabsTrigger value="dna">Strategy DNA</TabsTrigger>
            <TabsTrigger value="history">Versions</TabsTrigger>
            <TabsTrigger value="backtests">Backtests</TabsTrigger>
          </TabsList>

          <TabsContent value="logic" className="mt-4">
            <div className="flex flex-col gap-4">
              {/*
                The versioning promise, stated where the editing happens rather than only on
                the history tab. Someone about to change a rule is the one person who needs to
                know the change cannot reach a backtest that has already run — and the one
                most likely to assume that it can.
              */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="type-meta text-on-surface-variant">
                  {editing
                    ? "Saving records a new version. Backtests already run keep the rules they ran on."
                    : `On v${strategy.version}. Editing a rule saves a new version rather than changing this one.`}
                </p>
                {editing ? null : strategy.spec?.workflow ? (
                  <Button asChild variant="outline" size="sm">
                    <Link to="/strategies/new" search={{ edit: strategy.id }}>
                      <Pencil className="h-4 w-4" /> Edit in the staged builder
                    </Link>
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setSaved(null);
                      setConflict(null);
                      setEditing({
                        entry: strategy.entryConditions,
                        exit: strategy.exitConditions,
                        summary: "",
                        baseVersionId: currentVersionId(strategy),
                        requestId: crypto.randomUUID(),
                      });
                    }}
                  >
                    <Pencil className="h-4 w-4" /> Edit rules
                  </Button>
                )}
              </div>

              {/*
                Saving is where the loop usually stops, and a new version nobody runs is a
                strategy nobody learned anything from. So the confirmation carries the next
                step rather than just an acknowledgement — and it names the earlier version,
                because a run is only informative next to the one it is being compared with.
              */}
              {saved && !editing ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary bg-surface-container-high p-4">
                  <p className="type-value text-on-surface">
                    <span className="font-semibold">Saved as v{saved.version}.</span>{" "}
                    {saved.previous
                      ? `Run it over the same period you tested v${saved.previous} on to see what the change did.`
                      : "Run a backtest to see what the change did."}
                  </p>
                  <Button asChild size="sm">
                    <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                      <PlayCircle className="h-4 w-4" /> Backtest v{saved.version}
                    </Link>
                  </Button>
                </div>
              ) : null}

              {strategy.spec?.workflow ? (
                <Panel>
                  <PanelHeader
                    title="Top-down workflow"
                    subtitle="Setup → confluence → entry, on one instrument, evaluated on completed bars"
                  />
                  <ol
                    className="flex flex-col gap-1 pt-4 text-[13px] text-on-surface"
                    data-testid="staged-description"
                  >
                    {describeSpec(strategy.spec).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ol>
                </Panel>
              ) : null}
              <div className={strategy.spec?.workflow ? "hidden" : "grid gap-6 xl:grid-cols-2"}>
                <Panel>
                  <PanelHeader
                    title="Entry conditions"
                    subtitle="Every condition has to hold at the same time"
                  />
                  {editing ? (
                    <ConditionBuilder
                      className="pt-5"
                      conditions={editing.entry}
                      onChange={(entry) =>
                        setEditing((current) =>
                          current ? { ...current, entry, requestId: crypto.randomUUID() } : current,
                        )
                      }
                    />
                  ) : (
                    <LogicTree
                      className="pt-5"
                      conditions={strategy.entryConditions}
                      outcome={{
                        label: "Action",
                        value:
                          strategy.actions.find((a) => a.kind === "entry")?.detail ??
                          "Enter position",
                      }}
                    />
                  )}
                </Panel>
                <Panel>
                  <PanelHeader
                    title="Exit conditions"
                    subtitle="First condition met closes the position"
                  />
                  {editing ? (
                    <ConditionBuilder
                      className="pt-5"
                      conditions={editing.exit}
                      onChange={(exit) =>
                        setEditing((current) =>
                          current ? { ...current, exit, requestId: crypto.randomUUID() } : current,
                        )
                      }
                    />
                  ) : (
                    <LogicTree className="pt-5" conditions={strategy.exitConditions} />
                  )}
                </Panel>
              </div>

              {editing ? (
                <Panel>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="change-summary">What changed?</Label>
                    <Input
                      id="change-summary"
                      value={editing.summary}
                      onChange={(e) =>
                        setEditing((current) =>
                          current
                            ? {
                                ...current,
                                summary: e.target.value,
                                requestId: crypto.randomUUID(),
                              }
                            : current,
                        )
                      }
                      placeholder="e.g. Raised the RSI threshold from 60 to 70"
                    />
                    <p className="type-meta text-on-surface-variant">
                      Shown in the version history. Left blank, FortaFlow records which side of the
                      logic you edited.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button
                        onClick={() =>
                          save.mutate({
                            ...editing,
                            summary: editing.summary.trim() || describeRuleEdit(strategy, editing),
                          })
                        }
                        disabled={save.isPending || !dirty}
                      >
                        {save.isPending ? "Saving…" : "Save as a new version"}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => setEditing(null)}
                        disabled={save.isPending}
                      >
                        Discard changes
                      </Button>
                    </div>
                    {/*
                      Why Save is inert, said rather than left to be worked out. A version
                      identical to the one before it is noise in a history the compare screen
                      reads as a list of things that differ.
                    */}
                    {dirty ? null : (
                      <p className="type-meta text-on-surface-variant">
                        Change a rule to save a new version.
                      </p>
                    )}
                  </div>
                </Panel>
              ) : null}
            </div>
          </TabsContent>

          <TabsContent value="risk" className="mt-4">
            <div className="grid gap-6 xl:grid-cols-2">
              <Panel>
                <PanelHeader title="Risk rules" />
                <div className="divide-y divide-outline-variant pt-2">
                  <StatRow label="Risk per trade" value={percent(strategy.risk.riskPerTradePct)} />
                  <StatRow
                    label="Max concurrent positions"
                    value={strategy.risk.maxConcurrentPositions}
                  />
                  <StatRow
                    label="Max daily loss"
                    value={percent(strategy.risk.maxDailyLossPct)}
                    tone="negative"
                  />
                  <StatRow label="Stop loss" value={strategy.risk.stopLoss} />
                  <StatRow label="Take profit" value={strategy.risk.takeProfit} />
                  <StatRow label="Position sizing" value={strategy.risk.positionSizing} />
                </div>
              </Panel>
              <Panel>
                <PanelHeader title="Actions" />
                <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                  {strategy.actions.map((action) => (
                    <li key={action.id} className="py-3">
                      <p className="label-caps text-on-surface-variant">
                        {phraseActionKind(action.kind)}
                      </p>
                      <p className="mt-1 type-value text-on-surface">{action.label}</p>
                      <p className="data-mono mt-1 type-meta text-on-surface-variant">
                        {action.detail}
                      </p>
                    </li>
                  ))}
                </ul>
              </Panel>
            </div>
          </TabsContent>

          <TabsContent value="dna" className="mt-4">
            {dnaFailed ? (
              /*
                A failed DNA request is not a strategy that has never been analysed. The empty
                state below reads as "run a backtest first", which sends a trader off to
                re-run work whose analysis already exists and is simply not on screen.
              */
              <Panel className="border-destructive py-12 text-center">
                <h3 className="type-section-title text-on-surface">Could not load strategy DNA</h3>
                <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
                  The request for the DNA summary did not come back. Any analysis already generated
                  for this strategy is unaffected — this is the page failing to fetch it.
                </p>
                <Button variant="outline" className="mt-6" onClick={() => void refetchDna()}>
                  <RotateCcw className="h-4 w-4" /> Try again
                </Button>
              </Panel>
            ) : dna ? (
              <div className="grid gap-6 xl:grid-cols-3">
                {/*
                  `bg-primary/5` here was worse than subtle, it was absent: Panel merges
                  its className with twMerge, so a bg-* in the override deletes
                  bg-surface-container outright and left a 5% violet wash where the panel
                  body should be. The emphasis is a surface step now, not a hue — one rung
                  up the ramp separates this summary from its plain siblings in both
                  schemes, and a violet outline around a whole panel would be the one
                  decorative glow on an otherwise flat page.
                */}
                <Panel className="bg-surface-container-high">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-on-surface-variant" />
                    <span className="label-caps text-on-surface-variant">
                      Consistency &amp; robustness
                    </span>
                  </div>
                  <div className="mt-5 flex flex-col gap-5">
                    <div>
                      <div className="flex items-center justify-between type-value">
                        <span className="text-on-surface-variant">Consistency</span>
                        <span className="data-mono tabular-nums text-on-surface">
                          {dna.consistencyScore}/100
                        </span>
                      </div>
                      <Progress value={dna.consistencyScore} className="mt-2" />
                    </div>
                    {/* FFB-013: the composite "robustness /100" was withdrawn — its weights and
                        multipliers had no basis. Robustness is examined per scenario instead. */}
                    <p
                      className="type-meta text-on-surface-variant"
                      data-testid="robustness-withdrawn"
                    >
                      Robustness is not scored. Open a backtest&rsquo;s stress scenarios to see how
                      it changes under doubled costs, late entries, missed signals and each half of
                      the data.
                    </p>
                    <div className="divide-y divide-outline-variant">
                      <StatRow label="Best session" value={dna.bestSession} />
                      <StatRow label="Best timeframe" value={dna.bestTimeframe} />
                      <StatRow label="Volatility fit" value={dna.volatilityFit} />
                      <StatRow label="Trade frequency" value={dna.tradeFrequency} />
                    </div>
                    {/* The summary above is a qualitative profile. The full page derives its
                        numbers from the strategy's own backtested trades. */}
                    <Button asChild variant="outline" size="sm" className="w-full">
                      <Link to="/strategies/$strategyId/dna" params={{ strategyId: strategy.id }}>
                        <Network className="h-4 w-4" /> Full DNA profile
                      </Link>
                    </Button>
                  </div>
                </Panel>

                <Panel>
                  <PanelHeader title="Strengths" />
                  {/*
                    The marker carries the sign, the sentence stays readable. A whole
                    paragraph of mint was the app's profit colour spent on a qualitative
                    note — and three lines of saturated green next to three of red is
                    harder to read than either, which is the opposite of what a summary
                    is for. The panel heading is what names the polarity, so the glyph is
                    decoration on top of it.
                  */}
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.strengths.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-success" aria-hidden>
                          +
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Best conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.bestConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>

                <Panel>
                  <PanelHeader title="Weaknesses" />
                  <ul className="flex flex-col gap-3 pt-4">
                    {dna.weaknesses.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-destructive" aria-hidden>
                          −
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <PanelHeader title="Worst conditions" className="mt-6" />
                  <ul className="flex flex-col gap-2 pt-4">
                    {dna.worstConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Panel>
              </div>
            ) : (
              <Panel className="py-12 text-center type-value text-on-surface-variant">
                Strategy DNA is generated after the first completed backtest.
              </Panel>
            )}
          </TabsContent>

          <TabsContent value="history" className="mt-4">
            <Panel>
              <PanelHeader
                title="Version history"
                subtitle="Definitions are versioned, never overwritten"
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                {[...strategy.versions].reverse().map((version) => (
                  <li
                    key={version.id ?? version.version}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 py-3"
                  >
                    <span className="data-mono shrink-0 rounded-md border border-outline-variant bg-surface-container-high px-2 py-1 type-meta text-on-surface">
                      v{version.version}
                    </span>
                    <div className="min-w-0">
                      <p className="truncate type-value text-on-surface">{version.changeSummary}</p>
                      <p className="type-meta text-on-surface-variant">
                        {shortDate(version.createdAt)} ·{" "}
                        {version.confirmation ? (
                          <span className="text-success">
                            Confirmed {shortDate(version.confirmation.confirmedAt)}
                          </span>
                        ) : (
                          <span className="text-warning">Not confirmed — not backtestable</span>
                        )}
                      </p>
                      {/* Lineage (migration 0023). Absent = saved before ancestry was recorded;
                          it is said, never guessed from the order of the rows. */}
                      <p
                        className="type-meta text-on-surface-variant"
                        data-testid="version-lineage"
                      >
                        {version.lineage === "child"
                          ? `Edited from v${
                              strategy.versions.find((v) => v.id === version.parentVersionId)
                                ?.version ?? "an earlier version"
                            }`
                          : version.lineage === "root"
                            ? "First version"
                            : "Ancestry not recorded (saved before lineage tracking)"}
                      </p>
                      {/*
                        The one caveat this list must not swallow. A `reconstructed`
                        definition is the strategy as it stood when version history began,
                        not a record of what this version contained — the original was
                        overwritten before migration 0009 and is not recoverable. Presented
                        as a snapshot it would be worse than an absence, because there would
                        be no reason to doubt it. Warning-coloured and spelled out rather
                        than a badge, since the distinction is the sentence, not the label.
                      */}
                      {version.definitionSource === "reconstructed" ? (
                        <p className="mt-1 flex items-start gap-1.5 type-meta text-warning">
                          <TriangleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
                          <span>
                            Rules reconstructed — these are the strategy&rsquo;s rules from when
                            version history began, not a record of what v{version.version} held.
                          </span>
                        </p>
                      ) : null}
                    </div>
                    {version.winRateSnapshot ? (
                      <span className="data-mono type-value shrink-0 tabular-nums text-on-surface-variant">
                        {percent(version.winRateSnapshot)} WR
                      </span>
                    ) : (
                      <span />
                    )}
                  </li>
                ))}
              </ul>
            </Panel>
          </TabsContent>

          <TabsContent value="backtests" className="mt-4">
            <Panel>
              <PanelHeader
                title="Backtests"
                action={
                  <Button asChild size="sm" variant="outline">
                    <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                      Run new
                    </Link>
                  </Button>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-2">
                {(backtests ?? []).map((backtest) => (
                  <li key={backtest.id}>
                    {/* Hover lifts the row rather than turning every word in it violet.
                        The negative margin cancels the padding, so the highlight has a
                        gutter to sit in without shifting a single character. */}
                    <Link
                      to="/backtests/$backtestId"
                      params={{ backtestId: backtest.id }}
                      className="-mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-md px-2 py-3 transition-colors hover:bg-surface-container-high"
                    >
                      <div className="min-w-0">
                        <p className="data-mono truncate type-value text-on-surface">
                          {backtest.instrument} · {backtest.timeframe} · v{backtest.strategyVersion}
                        </p>
                        <p className="type-meta text-on-surface-variant">
                          {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                        </p>
                      </div>
                      <span className="data-mono type-value shrink-0 tabular-nums text-on-surface">
                        PF {backtest.metrics.profitFactor.toFixed(2)}
                      </span>
                    </Link>
                  </li>
                ))}
                {backtestsFailed ? (
                  /* A failed list is not an untested strategy. "No backtests yet" is the worst
                     available answer to a dropped request here — it reads the rules above as
                     unproven when they are not, and invites a trader to pay for runs they
                     have already done. */
                  <li className="py-8 text-center">
                    <p className="mx-auto max-w-md type-value text-on-surface-variant">
                      The list of runs for this strategy did not come back. Any completed backtests
                      are unaffected — this is the page failing to fetch them.
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-4"
                      onClick={() => void refetchBacktests()}
                    >
                      <RotateCcw className="h-4 w-4" /> Try again
                    </Button>
                  </li>
                ) : !backtests?.length ? (
                  <li className="py-8 text-center type-value text-on-surface-variant">
                    No backtests yet for this strategy.
                  </li>
                ) : null}
              </ul>
            </Panel>
          </TabsContent>
        </Tabs>
      </div>
    </AppShell>
  );
}
