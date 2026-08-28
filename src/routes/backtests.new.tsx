import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AlertCircle, AlertTriangle, ArrowLeft, PlayCircle, RefreshCw } from "lucide-react";
import { z } from "zod";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CostPreview } from "@/components/backtest/CostPreview";
import { RunStages, type RunStage } from "@/components/backtest/RunStages";
import { backtestService, profileService, strategyService } from "@/lib/services";
import { marketDataService } from "@/lib/services/marketDataService";
import { invalidateAfterBacktestRun } from "@/lib/queryInvalidation";
import { count, shortDate } from "@/lib/format";
import type { Timeframe } from "@/lib/types";
import { toast } from "sonner";

const searchSchema = z.object({ strategyId: z.string().optional() });

export const Route = createFileRoute("/backtests/new")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Run a backtest — FortaFlow" },
      {
        name: "description",
        content:
          "Choose a market, timeframe, period, starting capital and risk, then replay a strategy against real price history.",
      },
      { property: "og:title", content: "Run a backtest — FortaFlow" },
      { property: "og:description", content: "Test a strategy before you risk capital on it." },
    ],
  }),
  component: NewBacktest,
});

const timeframes = [
  "M1",
  "M5",
  "M15",
  "M30",
  "H1",
  "H4",
  "D1",
  "W1",
] as const satisfies readonly Timeframe[];

const instruments = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "XAU/USD",
  "BTC/USD",
  "ETH/USD",
  "US100",
] as const;

/** How each timeframe reads in a sentence, so labels are not four-letter codes alone. */
const timeframeLabels: Record<Timeframe, string> = {
  M1: "1 minute",
  M5: "5 minutes",
  M15: "15 minutes",
  M30: "30 minutes",
  H1: "1 hour",
  H4: "4 hours",
  D1: "1 day",
  W1: "1 week",
};

/**
 * Bars a 24/7 market would print per day, used only to reject a window that cannot
 * possibly work.
 *
 * Deliberately the most generous estimate available: forex closes at weekends and the
 * indices keep shorter hours still, so the real count is always lower than this. The
 * check below therefore only fires when the window is short enough to fail even under
 * the friendliest assumption, which keeps it from blocking a run that would have been
 * fine.
 */
const BARS_PER_DAY: Record<Timeframe, number> = {
  M1: 1440,
  M5: 288,
  M15: 96,
  M30: 48,
  H1: 24,
  H4: 6,
  D1: 1,
  W1: 1 / 7,
};

/**
 * The engine's own floor, mirrored here so the trader learns about it in a hundredth of
 * a second rather than after a four-second price fetch.
 *
 * It is a copy of `MIN_BARS` in src/lib/backtest/engine.ts, which is module-private. If
 * that constant moves, this check gets conservative rather than wrong — the engine still
 * throws its own sentence, and this one just stops catching the case early.
 */
const MIN_BARS = 50;

/**
 * `initial_capital` is `numeric(14, 2)`, so anything above this overflows on insert —
 * after the fetch and the whole replay have already run. Caught here instead.
 */
const MAX_CAPITAL = 999_999_999_999.99;

/** Above this, risk per trade is aggressive enough to be worth saying out loud. */
const AGGRESSIVE_RISK_PCT = 5;

/**
 * What the two account fields open at before the profile has been read.
 *
 * Named rather than inlined because the seeding below compares against them: the
 * trader's own figures are applied only while a field still holds one of these, so a
 * number they have already typed is never overwritten by a query that resolves a
 * moment later. `RISK_FALLBACK` deliberately equals `DEFAULT_RISK_PCT` in
 * profileService — a trader with no stored preference should see the same 1% either
 * way, rather than one number before the query and another after it.
 */
const CAPITAL_FALLBACK = "100000";
const RISK_FALLBACK = "1";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * WHY THE NUMERIC FIELDS ARE PARSED FROM STRINGS
 * They used to be `useState(1)` fed by `Number(e.target.value)`, which turns an empty
 * box into `NaN` and sends it onward. The engine does reject `NaN` — but only after the
 * price fetch, so clearing a field bought a four-second wait for a sentence about
 * capital. Strings in state, numbers out of the schema, errors before the network.
 *
 * WHY RISK IS CAPPED AT 100
 * The engine only asserts `riskPerTradePct > 0`, and sizing is
 * `(equity * risk) / 100 / stopDistance` with no ceiling and no floor under equity. At
 * 500 the first loser takes roughly five times the account, equity goes negative, and
 * every later signal is silently dropped by the `units > 0` guard — so the run
 * *completes*, with a negative equity curve and a truncated trade list, and nothing
 * anywhere says it was nonsense. Above 100 there is no reading of the result that is
 * true. 100 is also what `profiles.risk_pct` has been constrained to since migration
 * 0005, so this agrees with the rest of the app rather than inventing a number.
 */
const configSchema = z
  .object({
    strategyId: z.string().min(1, "Choose which strategy you want to test."),
    instrument: z.enum(instruments),
    timeframe: z.enum(timeframes),
    periodStart: z.string().min(1, "Enter the date the test should start from."),
    periodEnd: z.string().min(1, "Enter the date the test should run until."),
    initialCapital: z
      .string()
      .trim()
      .min(1, "Enter the balance this test should start with.")
      .refine((v) => Number.isFinite(Number(v)), "Starting balance must be a number.")
      .transform(Number)
      .refine((n) => n > 0, "Starting balance must be more than zero.")
      .refine(
        (n) => n <= MAX_CAPITAL,
        "That starting balance is larger than FortaFlow can store. Enter a figure under $1 trillion.",
      ),
    riskPerTradePct: z
      .string()
      .trim()
      .min(1, "Enter how much of the account each trade risks.")
      .refine((v) => Number.isFinite(Number(v)), "Risk per trade must be a number.")
      .transform(Number)
      .refine(
        (n) => n > 0 && n <= 100,
        "Risk per trade must be more than 0% and no more than 100%.",
      ),
  })
  .superRefine((value, ctx) => {
    const start = Date.parse(value.periodStart);
    const end = Date.parse(value.periodEnd);
    const issue = (path: "periodStart" | "periodEnd", message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

    if (!Number.isFinite(start)) return issue("periodStart", "That start date is not a real date.");
    if (!Number.isFinite(end)) return issue("periodEnd", "That end date is not a real date.");

    if (end <= start) {
      return issue("periodEnd", "The end date has to come after the start date.");
    }
    if (end > Date.parse(today())) {
      return issue(
        "periodEnd",
        "The end date is in the future, and no price history exists for it yet.",
      );
    }

    // Only fires when the window cannot work even for a market that never closes.
    const spanDays = (end - start) / 86_400_000;
    const optimisticBars = Math.floor(spanDays * BARS_PER_DAY[value.timeframe]);
    if (optimisticBars < MIN_BARS) {
      issue(
        "periodEnd",
        `On ${timeframeLabels[value.timeframe]} bars this period holds at most about ` +
          `${optimisticBars} of them, and a backtest needs ${MIN_BARS} before it can measure ` +
          `anything. Widen the period or pick a shorter timeframe.`,
      );
    }
  });

type FieldName =
  | "strategyId"
  | "instrument"
  | "timeframe"
  | "periodStart"
  | "periodEnd"
  | "initialCapital"
  | "riskPerTradePct";

type FieldErrors = Partial<Record<FieldName, string>>;

/** Tab order, so a rejected submit lands the caret on the first thing to fix. */
const FIELD_ORDER: readonly FieldName[] = [
  "strategyId",
  "instrument",
  "timeframe",
  "periodStart",
  "periodEnd",
  "initialCapital",
  "riskPerTradePct",
];

function collectErrors(issues: readonly z.ZodIssue[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    const key = issue.path[0];
    if (typeof key !== "string") continue;
    const field = key as FieldName;
    // First message per field wins; the later ones are usually the same problem
    // restated by a second refinement.
    if (!(field in errors)) errors[field] = issue.message;
  }
  return errors;
}

/** Native bubbles would preempt these, so the form carries `noValidate`. */
function FieldError({ id, message }: { id: string; message?: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 type-meta text-destructive">
      <AlertCircle className="mt-[3px] h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

const invalidStyles =
  "aria-invalid:border-destructive aria-invalid:ring-1 aria-invalid:ring-destructive/40";

function NewBacktest() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    data: strategies,
    isLoading: strategiesLoading,
    isError: strategiesError,
    refetch: refetchStrategies,
  } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  const [strategyId, setStrategyId] = useState(search.strategyId ?? "");
  const [instrument, setInstrument] = useState<(typeof instruments)[number]>("EUR/USD");
  const [timeframe, setTimeframe] = useState<Timeframe>("H1");
  const [periodStart, setPeriodStart] = useState("2024-01-01");
  const [periodEnd, setPeriodEnd] = useState("2025-01-01");
  /**
   * The trader's own balance and risk, which the profile already held and nothing read.
   *
   * `profiles.starting_equity` is what Settings collects and what every cash figure on the
   * dashboard is measured against; `profiles.risk_pct` is what onboarding asks for. Both were
   * ignored here, so somebody who told FortaFlow they trade a $4,000 account at 0.5% got this
   * form pre-filled with $100,000 at 1% and a result page quoting profit in dollars that were
   * never theirs. The percentages would survive the mismatch; nothing denominated in currency
   * would.
   *
   * One query for two reads because they are two columns of the same profiles row, and
   * separate queries would mean two loading states feeding one seeding decision.
   *
   * `startingEquityState` rather than `startingEquity`: the column has been nullable since
   * migration 0013 so that "never set" is representable, and the plain accessor substitutes
   * DEFAULT_STARTING_EQUITY for the null. That constant is fine as a divisor and wrong here —
   * seeding 10,000 into a field labelled "Starting balance" presents a placeholder as the
   * trader's own figure, which is exactly what the `isSet` flag exists to prevent. Capital is
   * therefore left at the form default when nobody has set a balance, and the hint under the
   * field only appears when the number really did come from the profile.
   */
  const { data: profileDefaults } = useQuery({
    queryKey: ["backtest-form-defaults"],
    queryFn: async () => {
      const [preferences, equity] = await Promise.all([
        profileService.preferences(),
        profileService.startingEquityState(),
      ]);
      return {
        riskPct: preferences.riskPct,
        ...(equity.isSet ? { capital: equity.value } : {}),
      };
    },
  });

  const [initialCapital, setInitialCapital] = useState(CAPITAL_FALLBACK);
  const [riskPerTradePct, setRiskPerTradePct] = useState(RISK_FALLBACK);

  const selectedStrategy = strategies?.find((entry) => entry.id === strategyId);

  /**
   * The risk field follows the chosen strategy, until the trader edits it.
   *
   * It used to open at a hardcoded 1% whatever the strategy said, so every template shipped
   * with its own risk setting — 0.5% on one, 0.75% on another — was tested at twice or
   * one-and-a-third times it by default, and the number on the strategy page was not the
   * number that produced the result. Size is risk divided by stop distance, so that is not a
   * cosmetic gap: it moves every P&L and drawdown figure the run reports. The engine now
   * notes the override when one survives to a run, and this stops it happening by accident.
   *
   * Seeded during render against the id it was last seeded from rather than in an effect.
   * The strategies arrive from a query, so an effect would paint 1% first and correct it
   * afterwards; comparing here re-renders before anything commits. Editing the field does not
   * change that id, so a trader's own number is never overwritten — only picking a different
   * strategy re-seeds. A declared 0 is ignored because the form requires a positive number
   * and seeding an invalid value would open the screen already in error.
   */
  const [riskSeededFrom, setRiskSeededFrom] = useState<string | null>(null);
  if (selectedStrategy && riskSeededFrom !== selectedStrategy.id) {
    setRiskSeededFrom(selectedStrategy.id);
    if (selectedStrategy.risk.riskPerTradePct > 0) {
      setRiskPerTradePct(String(selectedStrategy.risk.riskPerTradePct));
    }
  }

  /**
   * The profile seeds the same two fields, once, and always loses a contest.
   *
   * Same render-time technique and the same reason as above. The precedence is the point:
   * a strategy's declared risk is the number its saved results were produced at, so it
   * outranks a global preference, and the guard is `!selectedStrategy` rather than a check on
   * the seeded value. Both blocks run in one render pass, where `riskPerTradePct` still holds
   * its pre-update value, so comparing against the fallback would let this block fire in the
   * very render the strategy block seeds and queue the later — losing — write. Asking whether
   * a strategy is selected at all cannot race. When a strategy arrives after this has already
   * seeded, the block above overwrites it, which is the same ordering by a different route.
   *
   * The fallback comparisons protect the trader's typing: the profile row can resolve after
   * they have started filling the form in, and a field they have touched must not be replaced.
   * There is no id to compare against here as there is for strategies, because there is only
   * ever one profile — hence the plain once-only flag.
   */
  const [profileSeeded, setProfileSeeded] = useState(false);
  if (profileDefaults && !profileSeeded) {
    setProfileSeeded(true);
    if (profileDefaults.capital !== undefined && initialCapital === CAPITAL_FALLBACK) {
      setInitialCapital(String(profileDefaults.capital));
    }
    if (!selectedStrategy && riskPerTradePct === RISK_FALLBACK) {
      setRiskPerTradePct(String(profileDefaults.riskPct));
    }
  }

  /**
   * Where each seeded number came from, said under the field it landed in.
   *
   * Derived from the value on screen rather than from whether a seed fired, so a hint never
   * outlives the number it describes: type over a seeded field and the note goes, and a
   * profile balance that happens to equal the form default is still attributed correctly.
   */
  const capitalFromProfile =
    profileDefaults?.capital !== undefined && initialCapital === String(profileDefaults.capital);
  const riskFromStrategy =
    selectedStrategy !== undefined &&
    riskPerTradePct === String(selectedStrategy.risk.riskPerTradePct);
  const riskSource =
    riskFromStrategy && selectedStrategy
      ? `${selectedStrategy.name} declares this risk — it is what its saved results were run at.`
      : profileDefaults !== undefined && riskPerTradePct === String(profileDefaults.riskPct)
        ? "Your default risk. A strategy that declares its own replaces it."
        : undefined;

  const [errors, setErrors] = useState<FieldErrors>({});
  const [running, setRunning] = useState(false);
  const [stageIndex, setStageIndex] = useState(0);
  const [dataDetail, setDataDetail] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const raw = {
    strategyId,
    instrument,
    timeframe,
    periodStart,
    periodEnd,
    initialCapital,
    riskPerTradePct,
  };

  const riskValue = Number(riskPerTradePct);
  const riskIsAggressive =
    Number.isFinite(riskValue) && riskValue > AGGRESSIVE_RISK_PCT && riskValue <= 100;

  const capitalForPreview = Number(initialCapital);

  /**
   * Two stages, because two is how many this screen can honestly attest to.
   *
   * `backtestService.run` takes no progress callback and `runBacktest` is a synchronous
   * loop, so the replay, the metrics and the three inserts are one opaque await from
   * here. Splitting the price fetch out is what makes the first stage real: the bars are
   * cached by (instrument, timeframe, from, to), so the fetch below warms exactly the
   * entry the service then reads, and the trader sees the slow step — the one that
   * retries twice over four seconds against a rate-limited provider — as a step rather
   * than as a spinner that appears to have hung.
   *
   * The second stage's detail names what the engine verifiably does in that await:
   * costs are charged (engine.ts:347 into the fills at 433 and 504, commission at 435),
   * each trade is sized from risk and stop distance (engine.ts:508), and the run is
   * persisted. No stage claims a step the code does not perform.
   */
  const stages: readonly RunStage[] = [
    {
      id: "data",
      label: `Loading ${instrument} price history`,
      detail: dataDetail ?? undefined,
    },
    {
      id: "replay",
      label: "Replaying your strategy bar by bar",
      detail: "Sizing each trade, charging spread and slippage, then saving the run",
    },
  ];

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running) return;

    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
      const found = collectErrors(parsed.error.issues);
      setErrors(found);
      setFailure(null);
      // Focus rather than only colour: the first problem is often below the fold on a
      // phone, and a red border nobody scrolls to is not a message.
      const first = FIELD_ORDER.find((field) => found[field]);
      if (first) document.getElementById(first)?.focus();
      return;
    }

    setErrors({});
    setFailure(null);
    setRunning(true);
    setStageIndex(0);
    setDataDetail(null);

    const config = parsed.data;

    try {
      const series = await marketDataService.candles({
        instrument: config.instrument,
        timeframe: config.timeframe,
        from: config.periodStart,
        to: config.periodEnd,
      });
      setDataDetail(`${count(series.candles.length)} bars from ${series.sourceLabel}`);
      setStageIndex(1);

      const backtest = await backtestService.run({
        strategyId: config.strategyId,
        instrument: config.instrument,
        timeframe: config.timeframe,
        periodStart: config.periodStart,
        periodEnd: config.periodEnd,
        initialCapital: config.initialCapital,
        riskPerTradePct: config.riskPerTradePct,
      });

      toast.success("Backtest complete");
      // Before navigating, so the result screen and everything that lists runs mount
      // against a cache that knows this run exists. The DNA pages are in the list
      // because they are computed from the strategy's runs, not stored.
      await invalidateAfterBacktestRun(queryClient, config.strategyId);
      navigate({ to: "/backtests/$backtestId", params: { backtestId: backtest.id } });
    } catch (error) {
      // The services below already write for a trader — they name the instrument, the
      // timeframe the provider will not serve, or the window that fell outside it. The
      // fallback names the same things rather than saying a run "failed", so the sentence
      // is actionable even when the thrown one is not.
      const message =
        error instanceof Error && error.message
          ? error.message
          : `Could not run this backtest on ${config.instrument} ${config.timeframe} between ` +
            `${shortDate(config.periodStart)} and ${shortDate(config.periodEnd)}.`;
      // Kept on the page as well as in a toast: this arrives after a wait long enough to
      // look away from, and a toast that has already timed out explains nothing.
      setFailure(message);
      toast.error(message);
    } finally {
      setRunning(false);
    }
  }

  const describedBy = (field: FieldName, ...hints: (string | false | undefined)[]) => {
    const ids = [...hints, errors[field] ? `${field}-error` : undefined].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    return ids.length ? ids.join(" ") : undefined;
  };

  return (
    <AppShell title="Run Backtest">
      <div className="flex flex-col gap-6">
        {/* h-9 and not a bare 13px line: this is a standalone navigation control, not a
            link inside a sentence, so SC 2.5.8's inline exception does not cover it. */}
        <Link
          to="/backtests"
          className="inline-flex h-9 w-fit items-center gap-2 rounded-md type-value text-on-surface-variant transition-colors hover:text-on-surface focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to backtests
        </Link>

        <form onSubmit={handleSubmit} noValidate className="max-w-2xl">
          <Panel>
            <PanelHeader
              title="Backtest setup"
              subtitle="Every run is stored against the strategy version it tested"
            />

            <fieldset disabled={running} className="grid gap-5 pt-5 md:grid-cols-2">
              <legend className="sr-only">Backtest settings</legend>
              <div className="flex flex-col gap-2 md:col-span-2">
                <Label htmlFor="strategyId" className="text-on-surface-variant">
                  Strategy
                </Label>
                <Select value={strategyId} onValueChange={setStrategyId} disabled={running}>
                  <SelectTrigger
                    id="strategyId"
                    className={invalidStyles}
                    aria-invalid={Boolean(errors.strategyId)}
                    aria-describedby={describedBy("strategyId")}
                  >
                    <SelectValue
                      placeholder={
                        strategiesLoading ? "Loading your strategies…" : "Choose a strategy"
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {(strategies ?? []).map((s) => (
                      <SelectItem key={s.id} value={s.id}>
                        {s.name} (v{s.version})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError id="strategyId-error" message={errors.strategyId} />
                {strategiesError ? (
                  /* An empty dropdown reads as "you have no strategies", which is the
                     wrong story when the read simply broke. */
                  <div className="flex flex-wrap items-center gap-2">
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0 text-destructive"
                      aria-hidden="true"
                    />
                    <p className="type-meta text-on-surface-variant">
                      Could not load your strategies.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void refetchStrategies()}
                    >
                      <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      Try again
                    </Button>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="instrument" className="text-on-surface-variant">
                  Market
                </Label>
                <Select
                  value={instrument}
                  onValueChange={(v) => setInstrument(v as (typeof instruments)[number])}
                  disabled={running}
                >
                  <SelectTrigger id="instrument">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {instruments.map((i) => (
                      <SelectItem key={i} value={i}>
                        {i}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="timeframe" className="text-on-surface-variant">
                  Timeframe
                </Label>
                <Select
                  value={timeframe}
                  onValueChange={(v) => setTimeframe(v as Timeframe)}
                  disabled={running}
                >
                  <SelectTrigger id="timeframe">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {timeframes.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t} · {timeframeLabels[t]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="periodStart" className="text-on-surface-variant">
                  Test from
                </Label>
                <Input
                  id="periodStart"
                  type="date"
                  max={today()}
                  value={periodStart}
                  disabled={running}
                  onChange={(e) => setPeriodStart(e.target.value)}
                  className={invalidStyles}
                  aria-invalid={Boolean(errors.periodStart)}
                  aria-describedby={describedBy("periodStart")}
                />
                <FieldError id="periodStart-error" message={errors.periodStart} />
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="periodEnd" className="text-on-surface-variant">
                  Test until
                </Label>
                <Input
                  id="periodEnd"
                  type="date"
                  max={today()}
                  value={periodEnd}
                  disabled={running}
                  onChange={(e) => setPeriodEnd(e.target.value)}
                  className={invalidStyles}
                  aria-invalid={Boolean(errors.periodEnd)}
                  aria-describedby={describedBy("periodEnd")}
                />
                <FieldError id="periodEnd-error" message={errors.periodEnd} />
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="initialCapital" className="text-on-surface-variant">
                  Starting balance (USD)
                </Label>
                <Input
                  id="initialCapital"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="1000"
                  value={initialCapital}
                  disabled={running}
                  onChange={(e) => setInitialCapital(e.target.value)}
                  className={invalidStyles}
                  aria-invalid={Boolean(errors.initialCapital)}
                  aria-describedby={describedBy(
                    "initialCapital",
                    capitalFromProfile && "initialCapital-source",
                  )}
                />
                <FieldError id="initialCapital-error" message={errors.initialCapital} />
                {capitalFromProfile && !errors.initialCapital ? (
                  <p id="initialCapital-source" className="type-meta text-on-surface-variant">
                    Your balance from Settings. Editing it here only changes this run.
                  </p>
                ) : null}
              </div>

              <div className="flex flex-col gap-2">
                <Label htmlFor="riskPerTradePct" className="text-on-surface-variant">
                  Risk per trade (%)
                </Label>
                <Input
                  id="riskPerTradePct"
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  max="100"
                  step="0.1"
                  value={riskPerTradePct}
                  disabled={running}
                  onChange={(e) => setRiskPerTradePct(e.target.value)}
                  className={invalidStyles}
                  aria-invalid={Boolean(errors.riskPerTradePct)}
                  aria-describedby={describedBy(
                    "riskPerTradePct",
                    riskSource && "riskPerTradePct-source",
                    riskIsAggressive && "riskPerTradePct-caution",
                  )}
                />
                <FieldError id="riskPerTradePct-error" message={errors.riskPerTradePct} />
                {riskSource && !errors.riskPerTradePct ? (
                  <p id="riskPerTradePct-source" className="type-meta text-on-surface-variant">
                    {riskSource}
                  </p>
                ) : null}
                {riskIsAggressive && !errors.riskPerTradePct ? (
                  /* A caution, not a rejection. The engine will run it and the arithmetic
                     is sound; it is the trader's risk appetite, and telling them what it
                     implies is more use than refusing. */
                  <p
                    id="riskPerTradePct-caution"
                    className="flex items-start gap-1.5 type-meta text-on-surface-variant"
                  >
                    <AlertTriangle
                      className="mt-[3px] h-3.5 w-3.5 shrink-0 text-warning"
                      aria-hidden="true"
                    />
                    <span>
                      Risking {riskValue}% per trade is aggressive — a run of ten losers takes
                      roughly two thirds of the account. The result will be volatile by
                      construction.
                    </span>
                  </p>
                ) : null}
              </div>
            </fieldset>

            <div className="mt-5">
              <CostPreview
                instrument={instrument}
                initialCapital={capitalForPreview}
                riskPerTradePct={riskValue}
              />
            </div>

            {running ? (
              <RunStages stages={stages} activeIndex={stageIndex} className="mt-5" />
            ) : null}

            {failure && !running ? (
              <div
                role="alert"
                className="mt-5 rounded-lg border border-destructive/40 bg-surface-container-low p-4"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                  <span className="label-caps text-destructive">This run did not happen</span>
                </div>
                <p className="mt-2 type-value text-on-surface-variant">{failure}</p>
                <p className="mt-2 type-meta text-on-surface-variant">
                  Nothing was saved to your library, so the settings above are still exactly what
                  you entered.
                </p>
              </div>
            ) : null}

            {/* Enabled even while the form is invalid, on purpose. A dead button explains
                nothing; submitting is what surfaces the messages and moves focus to the
                first field that needs fixing. The run itself is blocked in handleSubmit. */}
            <Button type="submit" disabled={running} className="mt-6 w-full">
              <PlayCircle className="h-4 w-4" aria-hidden="true" />
              {running ? "Running backtest…" : "Run backtest"}
            </Button>
          </Panel>
        </form>
      </div>
    </AppShell>
  );
}
