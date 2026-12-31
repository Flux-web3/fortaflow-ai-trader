import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { AlertCircle, AlertTriangle, PlayCircle, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { FactList, PageHeader } from "@/components/ui/report";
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
import { RunFailure } from "@/lib/backtest/runControl";
import { RunStages, type RunStage } from "@/components/backtest/RunStages";
import { backtestService, profileService, strategyService } from "@/lib/services";
import { invalidateAfterBacktestRun } from "@/lib/queryInvalidation";
import { count, shortDate } from "@/lib/format";
import type { Timeframe } from "@/lib/types";
import { ACCOUNT_CURRENCIES, DEFAULT_ACCOUNT_CURRENCY } from "@/lib/backtest/instruments";
import { validateCosts } from "@/lib/backtest/costs";
import {
  collectErrors,
  configSchema,
  conversionNeeded,
  costUnitFor,
  FIELD_ORDER,
  instruments,
  timeframeLabels,
  timeframes,
  today,
  type FieldErrors,
  type FieldName,
} from "@/lib/validation/backtestConfig";
import { strategyIdSearchSchema } from "@/lib/validation/routeSearch";
import { toast } from "sonner";
import { backtestEligibility } from "@/lib/backtest/eligibility";
import { BacktestEligibilityNotice } from "@/components/backtest/BacktestEligibilityNotice";
import { useRiskPrecedence } from "@/hooks/use-risk-precedence";

export const Route = createFileRoute("/backtests/new")({
  validateSearch: strategyIdSearchSchema,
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

/** Above this, risk per trade is aggressive enough to be worth saying out loud. */
const AGGRESSIVE_RISK_PCT = 5;

/**
 * What the capital field opens at before the profile has been read. Named because the
 * seeding below compares against it: the trader's own balance is applied only while the
 * field still holds this, so a number they have already typed is never overwritten by a
 * query that resolves a moment later. Risk has no such constant any more: it is derived
 * by `resolveRisk` (src/lib/backtest/riskPrecedence.ts), never seeded into state.
 */
const CAPITAL_FALLBACK = "100000";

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
  const { data: profileDefaults, isPending: profilePending } = useQuery({
    queryKey: ["backtest-form-defaults"],
    queryFn: async () => {
      // Strict read: a failed read is "no profile risk", never a default dressed up as one.
      const [preferences, equity] = await Promise.all([
        profileService.readPreferences().catch(() => null),
        profileService.startingEquityState(),
      ]);
      return {
        ...(preferences ? { riskPct: preferences.riskPct } : {}),
        ...(equity.isSet ? { capital: equity.value } : {}),
      };
    },
  });

  const [initialCapital, setInitialCapital] = useState(CAPITAL_FALLBACK);

  const selectedStrategy = strategies?.find((entry) => entry.id === strategyId);

  /**
   * Risk per trade is DERIVED, not seeded (FFB-053). The order is override → the strategy's
   * declared risk (the number its saved results were produced at) → the profile default →
   * a labelled placeholder. Because nothing is written into state when a query resolves, a
   * profile or strategy that arrives late can only change the value while the trader has
   * not typed one, and switching strategy never replaces a number they typed. "Use the
   * default" clears the override.
   *
   * The profile still seeds the capital field once, and only while it holds the fallback,
   * so a balance the trader has started typing is never replaced. A balance nobody set
   * (`isSet` false) is never presented as theirs.
   */
  const [profileSeeded, setProfileSeeded] = useState(false);
  if (profileDefaults && !profileSeeded) {
    setProfileSeeded(true);
    if (profileDefaults.capital !== undefined && initialCapital === CAPITAL_FALLBACK) {
      setInitialCapital(String(profileDefaults.capital));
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
  const {
    risk,
    setOverride: setRiskOverride,
    reset: resetRisk,
  } = useRiskPrecedence({
    strategyRisk: selectedStrategy?.risk.riskPerTradePct ?? null,
    ...(selectedStrategy ? { strategyName: selectedStrategy.name } : {}),
    profileRisk: profileDefaults?.riskPct ?? null,
    profilePending,
  });
  const riskPerTradePct = risk.display;
  const riskSource = risk.explanation;

  /**
   * Backtest eligibility: only a version the trader explicitly confirmed can be run
   * (migration 0022). Read from the strategy's own version history so the form can say so
   * before anything is fetched; backtestService and the database refuse it regardless, so
   * a direct visit or a forged request meets the same rule.
   */
  const { data: selectedDetail, isLoading: eligibilityLoading } = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
    enabled: strategyId !== "",
  });
  const eligibility = backtestEligibility(strategyId, selectedDetail, eligibilityLoading);

  // FFB-009 / FFB-010: account currency, conversion rate and cost overrides. Strings in
  // state like every other numeric field; empty cost boxes mean "use the default".
  const [accountCurrency, setAccountCurrency] = useState<string>(DEFAULT_ACCOUNT_CURRENCY);
  const [accountCurrencyChosen, setAccountCurrencyChosen] = useState(false);
  const [conversionRate, setConversionRate] = useState("");
  const [spread, setSpread] = useState("");
  const [slippage, setSlippage] = useState("");
  const [commissionPct, setCommissionPct] = useState("");
  const costUnit = costUnitFor(instrument);
  // Cost typos are reported while typing, not only on submit (FFB-010): the same validator
  // the schema and the service use, so the three can never disagree.
  const typedCost = (v: string) => (v.trim() === "" ? null : Number(v));
  const liveCost = validateCosts(instrument, {
    spread: typedCost(spread),
    slippage: typedCost(slippage),
    commissionPct: typedCost(commissionPct),
  });
  const liveCostError = (field: "spread" | "slippage" | "commissionPct") =>
    liveCost.ok ? undefined : liveCost.errors.find((e) => e.field === field)?.message;
  const needsRate = conversionNeeded(instrument, accountCurrency);

  const [errors, setErrors] = useState<FieldErrors>({});
  const [running, setRunning] = useState(false);
  const [stageIndex, setStageIndex] = useState(0);
  const [dataDetail, setDataDetail] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [failureKind, setFailureKind] = useState<FailureKind>("not-saved");
  const abort = useRef<AbortController | null>(null);
  /** A save whose outcome is unknown: retrying with this id cannot store it twice. */
  const unsettledRun = useRef<{ settings: string; runId: string } | null>(null);

  const raw = {
    strategyId,
    instrument,
    timeframe,
    periodStart,
    periodEnd,
    initialCapital,
    riskPerTradePct,
    accountCurrency,
    conversionRate: needsRate ? conversionRate : "",
    spread,
    slippage,
    commissionPct,
  };

  const riskValue = Number(riskPerTradePct);
  const riskIsAggressive =
    Number.isFinite(riskValue) && riskValue > AGGRESSIVE_RISK_PCT && riskValue <= 100;

  const capitalForPreview = Number(initialCapital);

  /**
   * Three stages, reported by `backtestService.run` as each one really begins. Cancel works
   * in the first two; once saving starts the run is finished, not abandoned half-written.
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
      detail: "Sizing each trade, charging spread and slippage",
    },
    { id: "save", label: "Saving the run and its trades" },
  ];

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running) return;

    // The database refuses a run of an unconfirmed version (0022) and so does the service;
    // saying so here, before price data is fetched, is the honest version of that refusal.
    if (eligibility === "unconfirmed") {
      setFailureKind("not-saved");
      setFailure(
        "This strategy's current version has not been confirmed, so it cannot be backtested. " +
          "Review and confirm it on the strategy page first.",
      );
      document.getElementById("strategy-eligibility")?.focus();
      return;
    }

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
    // The same settings after a save whose outcome is unknown continue that run; anything
    // else is a new one.
    const settings = JSON.stringify(config);
    const runId =
      unsettledRun.current?.settings === settings
        ? unsettledRun.current.runId
        : crypto.randomUUID();
    unsettledRun.current = null;
    const controller = new AbortController();
    abort.current = controller;

    try {
      const backtest = await backtestService.run(
        {
          strategyId: config.strategyId,
          instrument: config.instrument,
          timeframe: config.timeframe,
          periodStart: config.periodStart,
          periodEnd: config.periodEnd,
          initialCapital: config.initialCapital,
          riskPerTradePct: config.riskPerTradePct,
          account: {
            currency: config.accountCurrency,
            currencySource: accountCurrencyChosen ? "user" : "default",
            ...(config.conversionRate !== null
              ? {
                  fixedRate: {
                    rate: config.conversionRate,
                    source: `entered by the trader on the run form (${needsRate?.pair ?? "rate"})`,
                    asOf: today(),
                  },
                }
              : {}),
          },
          costs: {
            spread: config.spread,
            slippage: config.slippage,
            commissionPct: config.commissionPct,
          },
        },
        {
          runId,
          signal: controller.signal,
          onStage: (stage, detail) => {
            setStageIndex(["data", "replay", "save"].indexOf(stage));
            if (detail) setDataDetail(`${count(detail.bars)} bars from ${detail.sourceLabel}`);
          },
        },
      );

      toast.success("Backtest complete");
      // Before navigating, so the result screen and everything that lists runs mount
      // against a cache that knows this run exists. The DNA pages are in the list
      // because they are computed from the strategy's runs, not stored.
      await invalidateAfterBacktestRun(queryClient, config.strategyId);
      navigate({ to: "/backtests/$backtestId", params: { backtestId: backtest.id } });
    } catch (error) {
      const partlySaved = error instanceof RunFailure && error.partlySaved;
      if (error instanceof RunFailure && error.resumable)
        unsettledRun.current = { settings, runId };
      setFailureKind(
        partlySaved
          ? "partly-saved"
          : error instanceof RunFailure && error.reason === "cancelled_by_user"
            ? "cancelled"
            : "not-saved",
      );
      if (partlySaved) void invalidateAfterBacktestRun(queryClient, config.strategyId);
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
      if (error instanceof RunFailure && error.reason === "cancelled_by_user") toast(message);
      else toast.error(message);
    } finally {
      abort.current = null;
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
    <AppShell title="New backtest">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/backtests", label: "Backtests" }}
          eyebrow="New backtest"
          title="Configure a run"
          meta={
            <span>
              Every run is stored against the exact strategy version it tested. FortaFlow's own
              price history is not open to every account. You can always backtest your own price
              file on this device under{" "}
              <Link to="/data" className="text-primary underline underline-offset-2">
                Personal data
              </Link>
              ; it is never uploaded.
            </span>
          }
        />

        <form
          onSubmit={handleSubmit}
          noValidate
          className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_340px]"
        >
          <div className="flex min-w-0 flex-col">
            <FormSection
              step={1}
              title="Strategy"
              description="Only a confirmed version can be backtested."
            >
              <fieldset disabled={running} className="grid gap-5">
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
                  <BacktestEligibilityNotice
                    eligibility={eligibility}
                    version={selectedDetail?.version}
                    confirmLink={
                      <Link
                        to="/strategies/$strategyId"
                        params={{ strategyId }}
                        className="text-primary underline underline-offset-2"
                      >
                        Review and confirm it
                      </Link>
                    }
                  />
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
              </fieldset>
            </FormSection>
            <FormSection
              step={2}
              title="Market and period"
              description="The bars the engine replays, fetched for this window."
            >
              <fieldset disabled={running} className="grid gap-5 sm:grid-cols-2">
                <legend className="sr-only">Market and period</legend>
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
              </fieldset>
            </FormSection>
            <FormSection
              step={3}
              title="Capital and risk"
              description="Each trade is sized to risk this share of equity at its stop."
            >
              <fieldset disabled={running} className="grid gap-5 sm:grid-cols-2">
                <legend className="sr-only">Capital and risk</legend>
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
                    onChange={(e) => setRiskOverride(e.target.value)}
                    className={invalidStyles}
                    aria-invalid={Boolean(errors.riskPerTradePct)}
                    aria-describedby={describedBy(
                      "riskPerTradePct",
                      riskSource && "riskPerTradePct-source",
                      riskIsAggressive && "riskPerTradePct-caution",
                    )}
                  />
                  <FieldError id="riskPerTradePct-error" message={errors.riskPerTradePct} />
                  {!errors.riskPerTradePct ? (
                    <p
                      id="riskPerTradePct-source"
                      className="type-meta text-on-surface-variant"
                      data-testid="risk-source"
                      data-source={risk.source}
                    >
                      {riskSource}
                    </p>
                  ) : null}
                  {risk.source === "override" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="self-start"
                      onClick={() => {
                        resetRisk();
                        setErrors((current) => {
                          const { riskPerTradePct: _cleared, ...rest } = current;
                          return rest;
                        });
                      }}
                    >
                      Use the default
                    </Button>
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
            </FormSection>
            <FormSection
              step={4}
              title="Account and costs"
              description="Leave a cost empty to use the instrument default; every value used is recorded with the run."
            >
              <fieldset className="grid gap-5 sm:grid-cols-2" disabled={running}>
                <legend className="sr-only">Account and costs</legend>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="accountCurrency" className="text-on-surface-variant">
                    Account currency
                  </Label>
                  <Select
                    value={accountCurrency}
                    onValueChange={(v) => {
                      setAccountCurrency(v);
                      setAccountCurrencyChosen(true);
                    }}
                  >
                    <SelectTrigger id="accountCurrency" aria-describedby="accountCurrency-hint">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {ACCOUNT_CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p id="accountCurrency-hint" className="type-meta text-on-surface-variant">
                    {accountCurrencyChosen
                      ? "Your choice."
                      : "Default (USD) — change it if your account is in another currency."}{" "}
                    Money is exact only for instruments with a registered contract; otherwise it is
                    labelled indicative.
                  </p>
                </div>
                {needsRate ? (
                  <div className="flex flex-col gap-2">
                    <Label htmlFor="conversionRate" className="text-on-surface-variant">
                      {needsRate.quote} to {accountCurrency} rate ({needsRate.pair})
                    </Label>
                    <Input
                      id="conversionRate"
                      inputMode="decimal"
                      placeholder="e.g. 1.25"
                      value={conversionRate}
                      onChange={(e) => setConversionRate(e.target.value)}
                      className={invalidStyles}
                      aria-invalid={Boolean(errors.conversionRate)}
                      aria-describedby={describedBy("conversionRate", "conversionRate-hint")}
                    />
                    <FieldError id="conversionRate-error" message={errors.conversionRate} />
                    <p id="conversionRate-hint" className="type-meta text-on-surface-variant">
                      Neither currency of this pair is {accountCurrency}. One fixed rate is applied
                      to every trade; leave it empty and money is labelled indicative.
                    </p>
                  </div>
                ) : null}
                {(
                  [
                    ["spread", `Spread (${costUnit.plural}, round trip)`, spread, setSpread],
                    ["slippage", `Slippage (${costUnit.plural} per side)`, slippage, setSlippage],
                    ["commissionPct", "Commission (% per side)", commissionPct, setCommissionPct],
                  ] as const
                ).map(([field, label, value, set]) => (
                  <div key={field} className="flex flex-col gap-2">
                    <Label htmlFor={field} className="text-on-surface-variant">
                      {label}
                    </Label>
                    <Input
                      id={field}
                      inputMode="decimal"
                      placeholder="Default"
                      value={value}
                      onChange={(e) => set(e.target.value)}
                      className={invalidStyles}
                      aria-invalid={Boolean(errors[field] ?? liveCostError(field))}
                      aria-describedby={describedBy(field)}
                    />
                    <FieldError
                      id={`${field}-error`}
                      message={errors[field] ?? liveCostError(field)}
                    />
                  </div>
                ))}
              </fieldset>
              <div className="mt-6">
                <CostPreview
                  instrument={instrument}
                  initialCapital={capitalForPreview}
                  riskPerTradePct={riskValue}
                  accountCurrency={accountCurrency}
                  costs={{
                    spread: spread.trim() === "" ? null : Number(spread),
                    slippage: slippage.trim() === "" ? null : Number(slippage),
                    commissionPct: commissionPct.trim() === "" ? null : Number(commissionPct),
                  }}
                />
              </div>
            </FormSection>
          </div>

          <aside className="flex flex-col gap-4 lg:sticky lg:top-20">
            <div className="rounded-lg border border-outline-variant bg-surface-container-lowest">
              <p className="label-caps border-b border-outline-variant px-4 py-3 text-on-surface">
                Run summary
              </p>
              <FactList
                className="px-4 pb-2 [&>div:last-child]:border-0"
                facts={[
                  {
                    label: "Strategy",
                    value:
                      (strategies ?? []).find((x) => x.id === strategyId)?.name ?? "Not chosen",
                    mono: false,
                  },
                  { label: "Market", value: `${instrument} · ${timeframe}` },
                  { label: "From", value: periodStart || "—" },
                  { label: "Until", value: periodEnd || "—" },
                  { label: "Starting balance", value: initialCapital || "—" },
                  { label: "Risk per trade", value: riskPerTradePct ? `${riskPerTradePct}%` : "—" },
                  {
                    label: "Costs",
                    value:
                      spread.trim() || slippage.trim() || commissionPct.trim()
                        ? "Your values"
                        : "Defaults",
                    mono: false,
                  },
                ]}
              />
            </div>
            {running ? <RunStages stages={stages} activeIndex={stageIndex} /> : null}
            {running && stageIndex < 2 ? (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => abort.current?.abort()}
              >
                Cancel this run
              </Button>
            ) : null}

            {failure && !running ? (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-surface-container-low p-4"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                  <span className="label-caps text-destructive">
                    {FAILURE_COPY[failureKind].title}
                  </span>
                </div>
                <p className="mt-2 type-value text-on-surface-variant">{failure}</p>
                <p className="mt-2 type-meta text-on-surface-variant">
                  {FAILURE_COPY[failureKind].next}
                </p>
              </div>
            ) : null}

            {/* Enabled even while the form is invalid, on purpose. A dead button explains
                nothing; submitting is what surfaces the messages and moves focus to the
                first field that needs fixing. The run itself is blocked in handleSubmit. */}
            <Button
              type="submit"
              disabled={running || eligibility === "unconfirmed"}
              size="lg"
              className="w-full"
            >
              <PlayCircle className="h-4 w-4" aria-hidden="true" />
              {running ? "Running backtest…" : "Run backtest"}
            </Button>
            <p className="type-meta text-on-surface-variant">
              A historical simulation under the costs above — not a prediction or advice.
            </p>
          </aside>
        </form>
      </div>
    </AppShell>
  );
}

type FailureKind = "not-saved" | "partly-saved" | "cancelled";

/** What an ended run left behind, said exactly: "nothing was saved" only when that is known. */
const FAILURE_COPY: Record<FailureKind, { title: string; next: string }> = {
  "not-saved": {
    title: "This run did not happen",
    next: "Nothing was saved to your library, so the settings above are still exactly what you entered.",
  },
  "partly-saved": {
    title: "This run was not fully saved",
    next: "Your library may show it as unfinished; do not rely on that copy. Your settings are unchanged, so you can run it again.",
  },
  cancelled: {
    title: "Run cancelled",
    next: "Nothing was saved to your library. Your settings are unchanged.",
  },
};

/**
 * One numbered step of the run configuration: what it is on the left, its fields on the
 * right, divided from the next by a hairline. Steps are read top to bottom, and the
 * summary rail beside them shows what the run will cost before anything is submitted.
 */
function FormSection({
  step,
  title,
  description,
  children,
}: {
  step: number;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="grid gap-4 border-t border-outline-variant py-6 first:border-t-0 first:pt-0 md:grid-cols-[200px_minmax(0,1fr)] md:gap-8">
      <div>
        <p className="data-mono type-meta text-primary">{String(step).padStart(2, "0")}</p>
        <h3 className="mt-1 type-section-title text-on-surface">{title}</h3>
        <p className="mt-1 type-meta text-on-surface-variant">{description}</p>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}
