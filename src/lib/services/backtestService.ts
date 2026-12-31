import { currentVersionRow, formatVersion } from "../strategy/versionLabel";
import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  BACKTEST_COLUMNS,
  toBacktest,
  toBacktestInsert,
  toBacktestTradeInserts,
  type BacktestRow,
} from "@/lib/supabase/rows";
import { TIMEFRAMES } from "@/lib/backtest/calendar";
import { replayRules } from "@/lib/backtest/replay";
import { rulesOfVersion } from "@/lib/backtest/versionRules";
import { buildBacktestSummary } from "@/lib/backtest/summary";
import { validateCosts, type CostInput } from "@/lib/backtest/costs";
import type { AccountSettings } from "@/lib/backtest/instruments";
import { instrumentSpec } from "@/lib/backtest/instrument";
import {
  assertNotCutShort,
  assertWindowWithinLimit,
  reasonOf,
  RunFailure,
  throwIfCancelled,
  withDeadline,
  type AttemptStage,
} from "@/lib/backtest/runControl";
import { attemptRecorder } from "@/lib/services/backtestAttemptService";
import { buildManifest, serverFeedSemantics } from "@/lib/backtest/manifest";
import { marketDataService } from "@/lib/services/marketDataService";
import { strategyService } from "@/lib/services/strategyService";
import { limitationSummary, type Disposition } from "@/lib/strategy/confirmation";
import type { Backtest, BacktestDiagnostics, StrategyDefinition, Timeframe } from "@/lib/types";

/**
 * Backtests: real bars, real replay, real storage.
 *
 * `run()` fetches price history through the market-data Edge Function, replays the
 * strategy's compiled rules over it in `@/lib/backtest/engine`, and writes what came
 * out. Nothing here invents a number. The engine reports what it could not test
 * alongside what it could, and that provenance is stored with the run — see
 * `diagnostics` below.
 *
 * Everything happens in the tab. That is the right shape for MVP-length runs (a
 * couple of years of H1 bars replays in well under a second) and the wrong shape for
 * the multi-year M1 sweeps the roadmap wants later. The engine is deliberately pure —
 * no fetch, no Supabase, no clock — so moving it behind a job queue is a change to
 * this file and not to the mathematics.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

const nowIso = () => new Date().toISOString();

export interface BacktestConfig {
  strategyId: string;
  instrument: string;
  timeframe: Timeframe;
  periodStart: string;
  periodEnd: string;
  initialCapital: number;
  riskPerTradePct: number;
  /** FFB-009: the account the money is stated in. Absent -> risk-normalised, indicative. */
  account?: AccountSettings;
  /** FFB-010: the trader's cost overrides; anything not given is the default estimate. */
  costs?: CostInput;
}

/** How the caller follows and stops one attempt (FFB-023). All optional. */
export interface RunOptions {
  /**
   * The id the stored run will have. Reusing it after a save whose outcome is unknown
   * continues that run instead of storing a second copy of it.
   */
  runId?: string;
  /** Aborting stops the run at the next point where stopping leaves nothing half-written. */
  signal?: AbortSignal;
  /** Called as each awaited step really begins. */
  onStage?: (stage: AttemptStage, detail?: { bars: number; sourceLabel: string }) => void;
}

/** Let the browser paint the stage and deliver a pending Cancel click before a long step. */
const yieldToPage = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export const backtestService = {
  /**
   * Every run, newest first — matching the (user_id, run_at desc) index.
   *
   * Trades come along with each run. They are what the DNA profile and the
   * stress test are computed from, and both of those reach the data through this
   * method, so making the caller ask for them separately would only mean two
   * round trips for the same rows. A real run over a couple of years of H1 bars
   * produces tens to a few hundred trades, so a library of 50 runs is in the low
   * thousands of embedded rows — comfortable, but not comfortable forever. Once
   * multi-year M1 runs land, split this into a summary list plus a
   * trades-by-backtest read rather than paginating the embed.
   */
  async list(strategyId?: string): Promise<Backtest[]> {
    let request = getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .order("run_at", { ascending: false });

    if (strategyId) request = request.eq("strategy_id", strategyId);

    const { data, error } = await request;
    if (error) fail("load your backtests", error);
    return (data as unknown as BacktestRow[]).map(toBacktest);
  },

  async get(id: string): Promise<Backtest | undefined> {
    const { data, error } = await getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .eq("id", id)
      .maybeSingle();

    if (error) fail("load that backtest", error);
    return data ? toBacktest(data as unknown as BacktestRow) : undefined;
  },

  /**
   * Fetch the bars, replay the strategy, store the result.
   *
   * The order matters twice over.
   *
   * Data and computation come *before* the first write. A run that cannot happen —
   * an instrument the providers do not carry, a window with 30 bars in it, a strategy
   * whose every rule is untestable — leaves nothing behind. The trader gets the
   * sentence explaining why and their library stays clean, rather than accumulating
   * `failed` rows for questions that were never asked properly.
   *
   * Then three statements, in an order chosen so a half-written run is never mistaken
   * for a finished one. The run is inserted as `running`, its trades are written, and
   * only then is it marked `complete`. Writing it as `complete` up front would be one
   * round trip cheaper, but a failed trade insert would leave a run that claims 84
   * trades and shows an empty table — and nothing downstream could tell that apart
   * from a real result. The final update doubles as the read, so the extra statement
   * costs a round trip, not a query.
   *
   * The attempt itself is recorded separately (backtestAttemptService), because a run that
   * fails before its first write otherwise leaves no trace that anyone could count.
   */
  async run(config: BacktestConfig, options: RunOptions = {}): Promise<Backtest> {
    const runId = options.runId ?? crypto.randomUUID();
    // A resumed save is a new attempt at the same run, so the two ids are separate.
    const attempt = attemptRecorder(crypto.randomUUID());
    let stage: AttemptStage = "data";
    const enter: NonNullable<RunOptions["onStage"]> = (next, detail) => {
      stage = next;
      options.onStage?.(next, detail);
    };
    attempt.begin(config.timeframe);
    try {
      const run = await backtestService.execute(config, runId, options.signal, enter, attempt);
      attempt.finish("succeeded", { backtestId: run.id });
      return run;
    } catch (error) {
      const reason = reasonOf(error, stage);
      attempt.finish(reason === "cancelled_by_user" ? "cancelled" : "failed", { reason });
      throw error;
    }
  },

  /** The run itself. Call {@link run}: it records the attempt around this. */
  async execute(
    config: BacktestConfig,
    runId: string,
    signal: AbortSignal | undefined,
    enter: NonNullable<RunOptions["onStage"]>,
    attempt: ReturnType<typeof attemptRecorder>,
  ): Promise<Backtest> {
    enter("data");
    const userId = await requireUserId();
    const strategy = await strategyService.get(config.strategyId);
    if (!strategy) throw new Error("Strategy not found");

    // The version row whose stored definition this run replays — the reproducibility
    // anchor migration 0009 added. Found by LABEL under the one rule (versionLabel.ts), so
    // a legacy strategy at "v1.0" resolves its "1.0" row, and never by position in the
    // history. A malformed label, no row, or two rows for one label is refused here rather
    // than guessed. The row is then read by its id: the id is the authority from here on.
    const pick = currentVersionRow(strategy);
    if (!pick.ok && pick.reason !== "missing") {
      throw new Error(
        pick.reason === "ambiguous"
          ? `More than one saved version of this strategy is labelled ${formatVersion(strategy.version)}, so the run cannot say which one it tested. Nothing was run.`
          : `This strategy's version label (${strategy.version}) is not a version number, so a run could not be attributed to a saved version. Nothing was run.`,
      );
    }
    const pickedId = pick.ok ? pick.row.id : undefined;
    const { data: versionRow, error: versionError } = pickedId
      ? await getSupabase()
          .from("strategy_versions")
          .select("id, version, definition, strategy_version_confirmations ( dispositions )")
          .eq("id", pickedId)
          .eq("strategy_id", strategy.id)
          .maybeSingle()
      : { data: null, error: null };

    if (versionError) fail("resolve the strategy version", versionError);
    const resolved = versionRow as {
      id: string;
      version: string;
      definition: StrategyDefinition | null;
      strategy_version_confirmations?:
        { dispositions: Disposition[] | null } | { dispositions: Disposition[] | null }[] | null;
    } | null;
    const versionRowId = resolved?.id ?? null;
    const embedded = resolved?.strategy_version_confirmations;
    const confirmation = Array.isArray(embedded) ? embedded[0] : embedded;
    // Since migration 0021 a run must name the exact version row it replays, and the
    // database refuses one that does not. Only a strategy written before 0009 whose
    // backfill matched no label can get here; saving it once mints a version on file.
    // Said before any data is fetched, so nothing is written and nothing is wasted.
    if (!versionRowId) {
      throw new Error(
        `Version ${strategy.version} of this strategy has no saved definition, so a backtest ` +
          `of it could not be reproduced. Save the strategy once to record its rules as a ` +
          `new version, then run the backtest again.`,
      );
    }
    // Only a version the trader explicitly confirmed can be backtested (migration 0022).
    // Checked here so nothing is fetched or computed for a run the database would refuse
    // anyway; the database check stays the authority (a direct request meets it too).
    if (!confirmation) {
      throw new RunFailure(
        "not_eligible",
        `Version ${strategy.version} of this strategy has not been confirmed. Review it and ` +
          `confirm it on the strategy page, then run the backtest.`,
      );
    }
    const limitations = limitationSummary(confirmation.dispositions ?? []);
    // The confirmed snapshot is what is replayed (FFB-006): the run is recorded against
    // this version row, so it must test exactly this row's rules.
    if (!resolved?.definition) {
      throw new Error(
        `Version ${strategy.version} has no stored definition to replay, so it cannot be backtested.`,
      );
    }
    const rules = rulesOfVersion(resolved.definition);
    // Costs are validated before any data is fetched: a typo is the trader's to fix, not a
    // number to run with (FFB-010).
    const costCheck = validateCosts(config.instrument, config.costs ?? {});
    if (!costCheck.ok) throw new Error(costCheck.errors.map((e) => e.message).join(" "));
    const isCrypto = instrumentSpec(config.instrument).assetClass === "crypto";
    assertWindowWithinLimit(
      config.instrument,
      config.timeframe,
      config.periodStart,
      config.periodEnd,
      isCrypto,
    );
    throwIfCancelled(signal);
    const startedAt = nowIso();

    attempt.stage("data");
    const series = await withDeadline(
      marketDataService.candles({
        instrument: config.instrument,
        timeframe: config.timeframe,
        from: config.periodStart,
        to: config.periodEnd,
      }),
      { signal },
    );
    assertNotCutShort(series.candles, config.timeframe, config.periodEnd);
    enter("replay", { bars: series.candles.length, sourceLabel: series.sourceLabel });
    attempt.stage("replay", { provider: series.provider, bars: series.candles.length });
    await yieldToPage();
    throwIfCancelled(signal);

    // When the provider could not reach as far back as asked, the engine is told the
    // window it actually got. CAGR divides by elapsed time, and crediting a strategy
    // with two years of compounding over six months of bars would overstate it by a
    // factor of four. The requested dates are still what the run is stored under, with
    // the shortfall recorded in diagnostics.
    const effectiveStart = series.clampedFrom ?? config.periodStart;

    const result = replayRules({
      rules,
      strategyTimeframe: resolved.definition.timeframe,
      executionMs: TIMEFRAMES[config.timeframe].durationMs,
      candles: series.candles,
      instrument: config.instrument,
      initialCapital: config.initialCapital,
      riskPerTradePct: config.riskPerTradePct,
      periodStart: effectiveStart,
      periodEnd: config.periodEnd,
      costs: costCheck.overrides,
      costSources: costCheck.sources,
      ...(config.account ? { account: config.account } : {}),
      // The provider's own ticker identifies the contract (Binance serves BTC/USD as the
      // BTCUSDT spot pair); FX feeds are resolved from the pair the trader chose.
      ...(series.provider === "binance"
        ? { contractSymbol: series.ticker, productType: "spot" }
        : {}),
    });

    const engineDiagnostics: BacktestDiagnostics = {
      ...result.diagnostics,
      // What the trader acknowledged or excluded when they confirmed this version travels
      // with every run of it, so a partial test is never shown as the whole strategy.
      notes: [...limitations, ...result.diagnostics.notes],
      sourceLabel: series.sourceLabel,
      dataNotice: series.notice,
    };
    const feed = serverFeedSemantics(
      series.provider,
      engineDiagnostics.dataQuality?.volumeReported ?? false,
    );
    const diagnostics: BacktestDiagnostics = {
      ...engineDiagnostics,
      manifest: buildManifest({
        kind: "server",
        strategy: {
          id: strategy.id,
          name: rules.name,
          versionId: versionRowId,
          version: resolved.version,
          confirmed: true,
        },
        instrument: config.instrument,
        diagnostics: engineDiagnostics,
        dataset: {
          id: null,
          datasetFingerprint: null,
          source: series.sourceLabel,
          providerSymbol: series.ticker,
          timeframe: config.timeframe,
          requested: { from: config.periodStart, to: config.periodEnd },
          clamped: series.clampedFrom,
          priceBasis: feed.priceBasis,
          volumeSemantics: feed.volumeSemantics,
          retention: "not-retained",
          retentionNote:
            "Provider bars are not stored with the run (no retention right established). Reopening re-fetches the window and compares it with the input fingerprint.",
        },
        config: { initialCapital: config.initialCapital, riskPerTradePct: config.riskPerTradePct },
        // Completed here = computed; the stored status column is the persistence authority.
        lifecycle: { startedAt, completedAt: nowIso(), status: "computed" },
      }),
    };

    const draft = {
      strategyId: strategy.id,
      // The resolved row's own label, canonical: what the run is attributed to (0021
      // compares it with the row named by strategyVersionId).
      strategyVersion: resolved.version,
      // The version row whose stored definition this run replayed, resolved above from
      // the unique (strategy_id, version) pair. Never null here (see the guard above).
      strategyVersionId: versionRowId,
      instrument: config.instrument,
      timeframe: config.timeframe,
      periodStart: config.periodStart,
      periodEnd: config.periodEnd,
      initialCapital: config.initialCapital,
      riskPerTradePct: config.riskPerTradePct,
      status: "running" as const,
      runAt: nowIso(),
      metrics: result.metrics,
      equityCurve: result.equityCurve,
      rDistribution: result.rDistribution,
      sessionBreakdown: result.sessionBreakdown,
      aiSummary: buildBacktestSummary({
        strategyName: rules.name,
        strategyVersion: resolved.version,
        instrument: config.instrument,
        timeframe: config.timeframe,
        metrics: result.metrics,
        sessionBreakdown: result.sessionBreakdown,
        diagnostics,
      }),
      diagnostics,
    };

    // The last point where stopping leaves nothing behind. From the insert on, the run is
    // written to the end: a cancelled half-write would be worse than a finished one.
    await yieldToPage();
    throwIfCancelled(signal);
    enter("save");
    attempt.stage("save");

    const supabase = getSupabase();
    const { error: insertError } = await supabase
      .from("backtests")
      .insert({ id: runId, ...toBacktestInsert(draft, userId) });

    let tradesSaved = false;
    if (insertError) {
      if (insertError.code !== "23505") {
        // With a database code the insert was refused; without one the answer was lost, and
        // the row may be there. Retrying with the same id settles it either way.
        throw new RunFailure(
          "save_failed",
          `Could not start the backtest: ${insertError.message}`,
          !insertError.code,
        );
      }
      // This id was already stored: an earlier try's answer was lost. Continue that run.
      const { data: earlier, error: earlierError } = await supabase
        .from("backtests")
        .select(BACKTEST_COLUMNS)
        .eq("id", runId)
        .maybeSingle();
      const row = earlier ? toBacktest(earlier as unknown as BacktestRow) : null;
      if (earlierError || !row || row.strategyVersionId !== versionRowId) {
        throw new RunFailure("save_failed", "Could not continue saving this backtest.", true);
      }
      if (row.status === "complete") return row;
      tradesSaved = row.trades.length > 0;
      if (row.status === "failed" || (tradesSaved && row.trades.length !== result.trades.length)) {
        throw new RunFailure(
          "save_failed",
          "The earlier try at this backtest was saved incomplete. Run it again as a new backtest.",
          true,
          false,
        );
      }
    }

    if (result.trades.length && !tradesSaved) {
      const { error: tradesError } = await supabase
        .from("backtest_trades")
        .insert(toBacktestTradeInserts(result.trades, runId, userId));

      if (tradesError) {
        // Best effort — the throw below is the outcome that matters, and a status
        // update that also fails should not replace the error explaining why.
        // Once marked failed the run is final; if the mark did not land it can be resumed.
        const { error: markError } = await supabase
          .from("backtests")
          .update({ status: "failed" })
          .eq("id", runId);
        throw new RunFailure(
          "save_failed",
          `Could not save the backtest's trades: ${tradesError.message}`,
          true,
          markError !== null,
        );
      }
    }

    const { data, error } = await supabase
      .from("backtests")
      .update({ status: "complete" })
      .eq("id", runId)
      .select(BACKTEST_COLUMNS)
      .single();

    if (error) {
      throw new RunFailure("save_failed", `Could not finish the backtest: ${error.message}`, true);
    }

    // The library lists each strategy with a headline win rate and profit factor.
    // Those are now this: the strategy's most recent measured result. Best effort on
    // purpose — the run is saved and returned either way, and a failed stats refresh
    // is a stale number on a card, not a lost backtest. Written straight to the column
    // rather than through strategyService because measuring a strategy is not editing
    // it, and must not bump its version.
    if (result.trades.length) {
      await supabase
        .from("strategies")
        .update({
          stats: {
            trades: result.metrics.totalTrades,
            winRate: result.metrics.winRate,
            profitFactor: result.metrics.profitFactor,
            netReturnPct: result.metrics.netReturnPct,
            expectancyR: result.metrics.expectancy,
          },
        })
        .eq("id", strategy.id);
    }

    return toBacktest(data as unknown as BacktestRow);
  },

  async compare(ids: string[]): Promise<Backtest[]> {
    if (!ids.length) return [];
    const { data, error } = await getSupabase()
      .from("backtests")
      .select(BACKTEST_COLUMNS)
      .in("id", ids)
      .order("run_at", { ascending: false });

    if (error) fail("load those backtests", error);
    return (data as unknown as BacktestRow[]).map(toBacktest);
  },
};
