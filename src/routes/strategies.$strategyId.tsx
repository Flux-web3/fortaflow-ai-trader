import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  FileQuestion,
  FlaskConical,
  PlayCircle,
  Bell,
  Network,
  Pencil,
  RotateCcw,
  Sparkles,
  TriangleAlert,
} from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { StatRow } from "@/components/ui/metric-card";
import {
  Callout,
  EmptyState,
  FactList,
  Frame,
  MetaItem,
  PageHeader,
  StatStrip,
  type StatTone,
} from "@/components/ui/report";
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
import { cn } from "@/lib/utils";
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
const metricTone = (value: number): StatTone =>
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
        <Callout
          tone="danger"
          role="alert"
          title="Could not load this strategy"
          action={
            <Button size="sm" variant="outline" onClick={() => void refetch()}>
              <RotateCcw className="h-3.5 w-3.5" /> Try again
            </Button>
          }
        >
          The request for this strategy did not come back. Its rules and its version history are
          unaffected — this is the page failing to fetch them, not the definition being lost.
        </Callout>
      </AppShell>
    );
  }

  if (!strategy) {
    return (
      <AppShell title="Strategy">
        <EmptyState
          icon={<FileQuestion className="h-5 w-5" aria-hidden />}
          title="Strategy not found"
          action={
            <Button asChild>
              <Link to="/strategies">Back to library</Link>
            </Button>
          }
        >
          It may have been deleted, or the link points at a strategy in another account.
        </EmptyState>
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
    <AppShell title={strategy.name}>
      <div className="flex flex-col gap-6">
        <PageHeader
          back={{ to: "/strategies", label: "Strategy library" }}
          eyebrow={
            <>
              Strategy · v{strategy.version}
              <StatusPill status={strategy.status} />
            </>
          }
          title={strategy.name}
          meta={
            <>
              <MetaItem>{strategy.market}</MetaItem>
              <MetaItem mono>{strategy.instruments.join(", ")}</MetaItem>
              <MetaItem mono>{strategy.timeframe}</MetaItem>
              {strategy.sessions.length ? (
                <MetaItem>{strategy.sessions.join(", ")}</MetaItem>
              ) : null}
            </>
          }
          actions={
            /*
              The menu is never hidden: on a phone it is the whole toolbar (delete,
              duplicate, re-file). Create alert drops below `md` because Backtest is the
              one action a phone reader most needs and two buttons crowd the title.
            */
            <>
              <Button asChild variant="outline" size="sm" className="hidden md:inline-flex">
                <Link to="/alerts/new" search={{ strategyId: strategy.id }}>
                  <Bell className="h-4 w-4" /> Create alert
                </Link>
              </Button>
              <Button asChild size="sm">
                <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                  <PlayCircle className="h-4 w-4" /> Backtest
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
            </>
          }
        >
          {strategy.description || strategy.tags.length ? (
            <div className="flex flex-col gap-3">
              {strategy.description ? (
                <p className="max-w-3xl type-value text-on-surface-variant">
                  {strategy.description}
                </p>
              ) : null}
              {strategy.tags.length ? (
                <ul className="flex flex-wrap gap-1.5" aria-label="Tags">
                  {strategy.tags.map((tag) => (
                    <li
                      key={tag}
                      className="rounded-md bg-surface-container-high px-2 py-0.5 type-meta text-on-surface-variant"
                    >
                      #{tag}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </PageHeader>

        {/*
          Two decimals for expectancy, not the shared helper's one-decimal default.
          Expectancy in R lives in the 0.0x–0.5x band, where one decimal prints +0.16R and
          +0.24R as the same "+0.2R" — collapsing the exact difference it is read for.
        */}
        <StatStrip
          items={[
            {
              label: "Trades",
              value: count(strategy.stats.trades),
              tone: hasTrades && strategy.stats.trades < MEANINGFUL_SAMPLE ? "warning" : "neutral",
              hint: hasTrades ? "on the strategy record" : "none recorded on the strategy",
            },
            { label: "Win rate", value: hasTrades ? percent(strategy.stats.winRate) : "—" },
            {
              label: "Profit factor",
              value: hasTrades ? ratio(strategy.stats.profitFactor) : "—",
            },
            {
              label: "Net return",
              value: hasTrades ? percent(strategy.stats.netReturnPct, { sign: true }) : "—",
              tone: hasTrades ? metricTone(strategy.stats.netReturnPct) : "neutral",
            },
            {
              label: "Expectancy",
              value: hasTrades ? rMultiple(strategy.stats.expectancyR, { digits: 2 }) : "—",
              tone: hasTrades ? metricTone(strategy.stats.expectancyR) : "neutral",
            },
          ]}
        />

        {/*
          The five tiles above are arithmetic on `stats.trades` results and say nothing
          about how many that is. Stated here rather than left to the reader, because a
          profit factor over nine trades and one over four hundred render identically. The
          icon is decorative — the sentence carries it, so this survives greyscale.
        */}
        {hasTrades && strategy.stats.trades < MEANINGFUL_SAMPLE ? (
          <Callout
            tone="warning"
            title={`${count(strategy.stats.trades)} ${strategy.stats.trades === 1 ? "trade" : "trades"} is too small a sample to judge these figures on.`}
          >
            Around {MEANINGFUL_SAMPLE} trades is where they start to describe the rules rather than
            the sample. Backtest a longer period or a second instrument before changing how you
            trade.
          </Callout>
        ) : null}

        {conflict ? (
          <div
            role="alert"
            data-testid="version-conflict"
            className="relative flex flex-col gap-2 overflow-hidden rounded-md bg-surface-container py-3 pl-5 pr-4 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-warning"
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
          {/* Underlined tabs, the same treatment as a run's SubNav, so sibling views of
              one object look alike whether they are routes or in-page panels. */}
          <div className="-mx-1 overflow-x-auto border-b border-outline-variant">
            <TabsList className="h-auto min-w-max justify-start gap-1 rounded-none bg-transparent p-0 px-1">
              {(
                [
                  ["logic", "Logic"],
                  ["risk", "Risk"],
                  ["dna", "Strategy DNA"],
                  ["history", `Versions · ${strategy.versions.length}`],
                  ["backtests", `Backtests${backtests ? ` · ${backtests.length}` : ""}`],
                ] as const
              ).map(([value, label]) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="relative h-10 rounded-none bg-transparent px-3 font-normal text-on-surface-variant hover:text-on-surface data-[state=active]:bg-transparent data-[state=active]:font-semibold data-[state=active]:text-on-surface data-[state=active]:after:absolute data-[state=active]:after:inset-x-3 data-[state=active]:after:-bottom-px data-[state=active]:after:h-0.5 data-[state=active]:after:rounded-full data-[state=active]:after:bg-primary"
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <TabsContent value="logic" className="mt-6">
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
                <div className="relative flex flex-wrap items-center justify-between gap-3 overflow-hidden rounded-md bg-surface-container py-3 pl-5 pr-4 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-primary">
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
                <Frame
                  title="Top-down workflow"
                  meta="Setup → confluence → entry, on completed bars"
                  bodyClassName="p-0"
                >
                  <ol
                    className="divide-y divide-outline-variant/70"
                    data-testid="staged-description"
                  >
                    {describeSpec(strategy.spec).map((line, i) => (
                      <li
                        key={i}
                        className="grid grid-cols-[2rem_minmax(0,1fr)] gap-2 px-4 py-2.5 type-value text-on-surface"
                      >
                        <span className="data-mono type-meta text-outline" aria-hidden>
                          {String(i + 1).padStart(2, "0")}
                        </span>
                        <span>{line}</span>
                      </li>
                    ))}
                  </ol>
                </Frame>
              ) : null}
              <div className={strategy.spec?.workflow ? "hidden" : "grid gap-6 xl:grid-cols-2"}>
                <Frame title="Entry conditions" meta="Every condition has to hold at once">
                  {editing ? (
                    <ConditionBuilder
                      conditions={editing.entry}
                      onChange={(entry) =>
                        setEditing((current) =>
                          current ? { ...current, entry, requestId: crypto.randomUUID() } : current,
                        )
                      }
                    />
                  ) : (
                    <LogicTree
                      conditions={strategy.entryConditions}
                      outcome={{
                        label: "Action",
                        value:
                          strategy.actions.find((a) => a.kind === "entry")?.detail ??
                          "Enter position",
                      }}
                    />
                  )}
                </Frame>
                <Frame title="Exit conditions" meta="First condition met closes the position">
                  {editing ? (
                    <ConditionBuilder
                      conditions={editing.exit}
                      onChange={(exit) =>
                        setEditing((current) =>
                          current ? { ...current, exit, requestId: crypto.randomUUID() } : current,
                        )
                      }
                    />
                  ) : strategy.exitConditions.length ? (
                    <LogicTree conditions={strategy.exitConditions} />
                  ) : (
                    <p className="type-value text-on-surface-variant">
                      No exit conditions on this version. Stops and targets are listed under Risk.
                    </p>
                  )}
                </Frame>
              </div>

              {editing ? (
                <Frame title="Save as a new version">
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
                </Frame>
              ) : null}
            </div>
          </TabsContent>

          <TabsContent value="risk" className="mt-6">
            <div className="grid items-start gap-6 xl:grid-cols-2">
              <Frame title="Risk rules" bodyClassName="px-4 py-1">
                <FactList
                  className="[&>div:last-child]:border-b-0"
                  facts={[
                    { label: "Risk per trade", value: percent(strategy.risk.riskPerTradePct) },
                    {
                      label: "Max concurrent positions",
                      value: strategy.risk.maxConcurrentPositions,
                    },
                    {
                      label: "Max daily loss",
                      value: percent(strategy.risk.maxDailyLossPct),
                    },
                    { label: "Stop loss", value: strategy.risk.stopLoss },
                    { label: "Take profit", value: strategy.risk.takeProfit },
                    { label: "Position sizing", value: strategy.risk.positionSizing },
                  ]}
                />
              </Frame>
              <Frame title="Actions" meta={`${strategy.actions.length}`} bodyClassName="p-0">
                <ul className="flex flex-col divide-y divide-outline-variant/70">
                  {strategy.actions.map((action) => (
                    <li key={action.id} className="px-4 py-3">
                      <p className="label-caps text-primary">{phraseActionKind(action.kind)}</p>
                      <p className="mt-1 type-value text-on-surface">{action.label}</p>
                      <p className="data-mono mt-1 type-meta text-on-surface-variant">
                        {action.detail}
                      </p>
                    </li>
                  ))}
                </ul>
              </Frame>
            </div>
          </TabsContent>

          <TabsContent value="dna" className="mt-6">
            {dnaFailed ? (
              /*
                A failed DNA request is not a strategy that has never been analysed. The empty
                state below reads as "run a backtest first", which sends a trader off to
                re-run work whose analysis already exists and is simply not on screen.
              */
              <Callout
                tone="danger"
                role="alert"
                title="Could not load strategy DNA"
                action={
                  <Button size="sm" variant="outline" onClick={() => void refetchDna()}>
                    <RotateCcw className="h-3.5 w-3.5" /> Try again
                  </Button>
                }
              >
                The request for the DNA summary did not come back. Any analysis already generated
                for this strategy is unaffected — this is the page failing to fetch it.
              </Callout>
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
                <Frame
                  title={
                    <span className="inline-flex items-center gap-2">
                      <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden />
                      Consistency &amp; robustness
                    </span>
                  }
                >
                  <div className="flex flex-col gap-5">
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
                </Frame>

                <Frame title="Strengths">
                  {/*
                    The marker carries the sign, the sentence stays readable. A whole
                    paragraph of mint was the app's profit colour spent on a qualitative
                    note — and three lines of saturated green next to three of red is
                    harder to read than either, which is the opposite of what a summary
                    is for. The panel heading is what names the polarity, so the glyph is
                    decoration on top of it.
                  */}
                  <ul className="flex flex-col gap-3">
                    {dna.strengths.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-success" aria-hidden>
                          +
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <p className="label-caps mt-6 border-t border-outline-variant pt-4 text-on-surface-variant">
                    Best conditions
                  </p>
                  <ul className="mt-3 flex flex-col gap-2">
                    {dna.bestConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Frame>

                <Frame title="Weaknesses">
                  <ul className="flex flex-col gap-3">
                    {dna.weaknesses.map((item) => (
                      <li key={item} className="type-value text-on-surface">
                        <span className="text-destructive" aria-hidden>
                          −
                        </span>{" "}
                        {item}
                      </li>
                    ))}
                  </ul>
                  <p className="label-caps mt-6 border-t border-outline-variant pt-4 text-on-surface-variant">
                    Worst conditions
                  </p>
                  <ul className="mt-3 flex flex-col gap-2">
                    {dna.worstConditions.map((item) => (
                      <li key={item} className="type-value text-on-surface-variant">
                        · {item}
                      </li>
                    ))}
                  </ul>
                </Frame>
              </div>
            ) : (
              <EmptyState
                icon={<Network className="h-5 w-5" aria-hidden />}
                title="No DNA profile yet"
                action={
                  <Button asChild variant="outline">
                    <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                      <PlayCircle className="h-4 w-4" /> Run a backtest
                    </Link>
                  </Button>
                }
              >
                Strategy DNA is generated after the first completed backtest.
              </EmptyState>
            )}
          </TabsContent>

          <TabsContent value="history" className="mt-6">
            <Frame
              title="Version history"
              meta="Definitions are versioned, never overwritten"
              bodyClassName="px-4 py-2"
            >
              {/* A timeline: newest first, each version a node on one rule, so lineage
                  reads as a line through time rather than a stack of separate rows. */}
              <ol className="flex flex-col">
                {[...strategy.versions].reverse().map((version, index) => (
                  <li
                    key={version.id ?? version.version}
                    className="relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-4 py-3 before:absolute before:bottom-0 before:left-[1.1rem] before:top-0 before:w-px before:bg-outline-variant first:before:top-5 last:before:bottom-auto last:before:h-5"
                  >
                    <span
                      className={cn(
                        "data-mono relative z-10 shrink-0 rounded-md border px-2 py-1 type-meta",
                        index === 0
                          ? "border-primary bg-surface-container-lowest text-primary"
                          : "border-outline-variant bg-surface-container-high text-on-surface",
                      )}
                    >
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
              </ol>
            </Frame>
          </TabsContent>

          <TabsContent value="backtests" className="mt-6">
            <Frame
              title="Backtests"
              meta={backtests?.length ? `${backtests.length} runs` : undefined}
              action={
                <Button asChild size="sm" variant="outline">
                  <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
                    Run new
                  </Link>
                </Button>
              }
              bodyClassName="p-0"
            >
              {backtestsFailed ? (
                /* A failed list is not an untested strategy. "No backtests yet" is the worst
                   available answer to a dropped request here — it reads the rules above as
                   unproven when they are not, and invites a trader to pay for runs they
                   have already done. */
                <div className="p-4">
                  <Callout
                    tone="danger"
                    role="alert"
                    action={
                      <Button size="sm" variant="outline" onClick={() => void refetchBacktests()}>
                        <RotateCcw className="h-3.5 w-3.5" /> Try again
                      </Button>
                    }
                  >
                    The list of runs for this strategy did not come back. Any completed backtests
                    are unaffected — this is the page failing to fetch them.
                  </Callout>
                </div>
              ) : !backtests?.length ? (
                <div className="flex flex-col items-center gap-2 px-4 py-10 text-center">
                  <FlaskConical className="h-5 w-5 text-on-surface-variant" aria-hidden />
                  <p className="type-value text-on-surface-variant">
                    No backtests yet for this strategy.
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left">
                    <thead className="border-b border-outline-variant bg-surface-container-low">
                      <tr>
                        {["Run", "Period", "Trades", "Net", "PF"].map((h, i) => (
                          <th
                            key={h}
                            scope="col"
                            className={cn(
                              "label-caps px-4 py-2 font-normal text-on-surface-variant",
                              i > 1 && "text-right",
                            )}
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-outline-variant/70">
                      {backtests.map((backtest) => (
                        <tr
                          key={backtest.id}
                          className="relative transition-colors hover:bg-surface-container"
                        >
                          <td className="px-4 py-3">
                            {/* One anchor per row, stretched over it, so the row is a
                                single link target with a real href. */}
                            <Link
                              to="/backtests/$backtestId"
                              params={{ backtestId: backtest.id }}
                              className="data-mono type-value text-on-surface after:absolute after:inset-0 after:content-['']"
                            >
                              {backtest.instrument} · {backtest.timeframe} · v
                              {backtest.strategyVersion}
                            </Link>
                          </td>
                          <td className="px-4 py-3 type-meta text-on-surface-variant">
                            {shortDate(backtest.periodStart)} – {shortDate(backtest.periodEnd)}
                          </td>
                          <td className="data-mono px-4 py-3 text-right type-value text-on-surface-variant">
                            {count(backtest.metrics.totalTrades)}
                          </td>
                          <td
                            className={cn(
                              "data-mono px-4 py-3 text-right type-value",
                              toneFor(backtest.metrics.netReturnPct),
                            )}
                          >
                            {percent(backtest.metrics.netReturnPct, { sign: true })}
                          </td>
                          <td className="data-mono px-4 py-3 text-right type-value text-on-surface">
                            {backtest.metrics.profitFactor.toFixed(2)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Frame>
          </TabsContent>
        </Tabs>
      </div>
    </AppShell>
  );
}
