/**
 * The backtest engine: bars in, trades out.
 *
 * This replaced a function that called Math.random(). Worth stating plainly, because
 * everything downstream — the DNA profile, the stress tests, the robustness score,
 * the AI summary — was doing real mathematics on invented inputs, and none of those
 * files had to change for this to become real. Only this one did.
 *
 * THE TWO RULES THIS FILE EXISTS TO ENFORCE
 *
 * 1. No look-ahead. A signal is evaluated on a bar's close and the position opens at
 *    the *next* bar's open. Entering at the close of the bar that produced the signal
 *    is the single most common way a backtest lies: it is a fill at a price that was
 *    only knowable once the bar had finished, and it reliably turns a losing strategy
 *    into a profitable one. Nothing in the loop below reads an index above `i`, with
 *    one exception — `bars.time[i + 1]`, to know when the trading day ends, which is
 *    a clock rather than a price.
 *
 * 2. Pessimism where the data is silent. Within one bar we know the open, high, low
 *    and close but not the path between them, so when both the stop and the target
 *    sit inside a bar's range the stop is taken. It is not always what happened. It
 *    is the assumption that cannot flatter the strategy, and a backtest's only job is
 *    to be a number the trader can safely act on.
 *
 * WHAT THE RESULT CARRIES BESIDES METRICS
 * `diagnostics` — the rules that were skipped as untestable, the defaults that got
 * substituted for unparseable stops, the costs assumed, whether the direction was
 * declared or inferred, and `engineVersion`. A profit factor with no provenance is a
 * rumour; the UI shows these next to the number.
 *
 * `bars` — the price series the run replayed, and on each trade the timestamps, bar
 * indices, stop, target and size behind it. All of it was already computed to produce
 * the metrics and all of it used to be thrown away at the return statement, which left
 * the result page able to report that a strategy made 84 trades but unable to show
 * where any of them happened. The trade fields are optional on the type because they
 * are new and `BacktestTrade` is a persisted row; a run this engine produces always
 * fills them.
 *
 * Pure by construction: types and sibling modules only. No fetch, no Supabase, no
 * DOM, no clock. That is what lets the same code run in the browser tab now and in a
 * queue worker later, and it is what makes it testable without a network.
 */

import type {
  BacktestBar,
  BacktestDiagnostics,
  BacktestTrade,
  EquityPoint,
  RBucket,
  RiskRules,
  Session,
  StagedWorkflowRules,
  StrategyAction,
  StrategyCondition,
  Timeframe,
  TimeframeProvenance,
} from "../types";
import type { Candle } from "../marketData/types";
import { TIMEFRAMES, timeframeFromMs, type MarketCalendar } from "./calendar";

const TIMEFRAMES_MS = Object.fromEntries(
  Object.entries(TIMEFRAMES).map(([tf, info]) => [tf, info.durationMs]),
) as Record<Timeframe, number>;
import { aggregate, alignAsOf, htfCandles, MtfError } from "./mtf";
import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME, VOLUME } from "../marketData/types";
import { dataQualityRecord, describeFatalFindings, inspectCandles } from "./dataQuality";
import { costModelRecord } from "./costs";
import { fillModelRecord } from "./fillModel";
import { fingerprintCandles } from "./inputFingerprint";
import {
  conversionFor,
  INSTRUMENT_REGISTRY_VERSION,
  quoteToAccount,
  resolveContract,
  SIZING_VERSION,
  sizePosition,
  type AccountSettings,
} from "./instruments";
import { auditMetrics } from "./metricAudit";
import type { ConversionRecord, CostSource, SizingRecord } from "../types/quant";
import { buildExitPlan, describeExitPlan, type ExitPlan } from "./exits";
import { describeCosts, instrumentSpec, type InstrumentSpec } from "./instrument";
import {
  buildEquityCurve,
  buildRDistribution,
  buildSessionBreakdown,
  computeMetrics,
  type ExtendedMetrics,
} from "./metrics";
import {
  compileRules,
  inferDirection,
  inSession,
  primarySession,
  SeriesCache,
  type Bars,
  type CompiledCondition,
  type TimeframeContextData,
} from "./rules";
import {
  compileWorkflow,
  WorkflowError,
  workflowTimeframes,
  type CompiledWorkflow,
} from "./workflow";

export type { BacktestBar, BacktestDiagnostics } from "../types";

/**
 * The engine build, recorded on every run's diagnostics.
 *
 * Reproducibility is the product requirement this exists for: a stored backtest has to
 * be re-derivable, and it is not re-derivable from the strategy definition and the price
 * data alone — the same rules over the same bars give different trades under different
 * fill, cost and stop-management arithmetic. Without a version stamp there is no way to
 * tell a strategy that changed from an engine that changed, and the first time the two
 * are confused someone re-tunes a working strategy against a bug fix.
 *
 * BUMP THIS when a change to this file, `exits.ts`, `rules.ts`, `indicators.ts`,
 * `instrument.ts` or `metrics.ts` could make an existing run produce different numbers.
 * Minor for a change in output, patch for one that provably cannot alter any result
 * (new fields, comments, refactors). Adding the chart fields below is a minor bump and
 * not a major one on purpose: nothing existing changed value, the result only carries
 * more of what was already computed.
 *
 * It is not derived from package.json. The app version moves for reasons that have
 * nothing to do with the arithmetic — a button colour would invalidate every stored
 * run's provenance — and this has to move only when the numbers can.
 *
 * 1.2.0 — `rules.ts` now takes a level's side from the operand that produced it instead
 * of matching /high|low/ against the rule's text. `sweeps` on an outer Bollinger band or
 * a previous-day level was previously running the opposite test, and `breaks` crossed in
 * either direction under a guessed bias, so a run from 1.1.0 that used either operator
 * can legitimately disagree with one from 1.2.0. Nothing reconstructs those runs — the
 * stamp is what lets a trader see why the numbers moved.
 */
export const ENGINE_VERSION = "1.5.0";
// 1.5.0 (SPR-06/07): optional contract sizing in the account currency (instruments.ts),
// deterministic stress variants (entry delay, skipped signals), and versioned records of the
// instrument contract, sizing, costs, fill model, input fingerprint, data quality and metric
// audit in diagnostics. A run with no `account` and no `execution` produces exactly the
// trades and metrics 1.4.0 did; only diagnostics gained fields.
// 1.3.0 (Strategy Builder V1): conditions may carry a higher `timeframe`, evaluated on HTF
// bars aggregated from the execution bars and read only once completed (see mtf.ts). A
// definition with no such condition runs exactly as under 1.2.0.
// 1.4.0: a definition may carry a staged `workflow` (setup -> confluence -> entry, see
// workflow.ts), which then decides the entry signals. Definitions without one run exactly
// as under 1.3.0.

/** A run that cannot produce a meaningful answer, with a reason a trader can act on. */
export class BacktestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BacktestError";
  }
}

/**
 * Fewer bars than this and the answer is noise whatever it says.
 *
 * Not a technical floor — the loop runs happily on twelve bars. It is the point below
 * which reporting a win rate would be misleading, since most indicators have not
 * warmed up and a single trade would set every metric.
 */
const MIN_BARS = 50;

/** The part of a Strategy the engine needs. Narrow on purpose: everything else is UI. */
export interface StrategyRules {
  name: string;
  description: string;
  sessions: Session[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  actions: StrategyAction[];
  risk: RiskRules;
  /** When present, entries come from this staged lifecycle instead of `entryConditions`. */
  workflow?: StagedWorkflowRules;
}

export interface BacktestRunInput {
  strategy: StrategyRules;
  candles: Candle[];
  instrument: string;
  initialCapital: number;
  riskPerTradePct: number;
  /** The window as requested, used for CAGR — not the first and last bar received. */
  periodStart: string;
  periodEnd: string;
  /** Override the inferred spread, slippage or commission. */
  costs?: Partial<InstrumentSpec>;
  /** Which cost items the trader set (recorded in the cost model); the rest are defaults. */
  costSources?: Partial<Record<"spread" | "slippage" | "commission", CostSource>>;
  /**
   * The account the money is denominated in. With it, and an instrument the registry has a
   * contract for, positions are sized in lots/coins and P&L is converted to this currency.
   * Without it (or without a contract or a conversion rate), sizing is the legacy
   * risk-normalised kind and every money value is labelled indicative.
   */
  account?: AccountSettings;
  /** The data's product type when known, so a perpetual never resolves to a spot contract. */
  productType?: string;
  /**
   * The symbol the registry contract is resolved from, when it is not the display
   * instrument — e.g. the provider's own BTCUSDT for a run labelled "BTC/USD". Identity,
   * not inference: it is the ticker that actually served the bars.
   */
  contractSymbol?: string;
  /** Deterministic stress variants of the fill model (FFB-013). Absent = the normal model. */
  execution?: { entryDelayBars?: number; skipEveryNthSignal?: number };
  /**
   * Needed only when a condition names a higher timeframe: the execution bar length and
   * the market calendar the higher-timeframe bars are aggregated on. Without it such a
   * condition is reported as not applied, never guessed.
   */
  timeframes?: { executionMs: number; calendar: MarketCalendar };
}

export interface BacktestRunResult {
  trades: BacktestTrade[];
  metrics: ExtendedMetrics;
  equityCurve: EquityPoint[];
  rDistribution: RBucket[];
  sessionBreakdown: { session: Session; trades: number; winRate: number; netR: number }[];
  diagnostics: BacktestDiagnostics;
  /**
   * The bars the run was evaluated against, oldest first and index-aligned with the
   * `entryIndex`/`exitIndex` on every trade.
   *
   * ROW-ORIENTED, NOT THE ENGINE'S COLUMNAR `Bars`. The loop wants columns — it walks
   * one field across thousands of bars and a columnar layout keeps that on one
   * contiguous array — but every charting library this could plausibly feed
   * (lightweight-charts, Recharts, visx, uPlot's data adapters) takes an array of
   * objects, so exposing `Bars` would push a transposition into the render path where
   * it would run on every re-render rather than once here. The transposition is the
   * same cost either way; doing it in the engine puts it somewhere it happens once.
   *
   * The other reason is coupling. `Bars` is `rules.ts`'s internal shape, shared with
   * `SeriesCache` and the compiled conditions. Returning it would make a UI component
   * an importer of the rules module and would mean any future column added for the
   * indicator machinery silently becomes part of the public result contract.
   *
   * This is a copy, not a view: the caller cannot corrupt the run's own bars, and the
   * engine cannot be made to alias `input.candles`. At 12,000 bars it is roughly 1MB
   * of objects, which is affordable in a tab and is why nothing persists it — this
   * field exists to be drawn by the page that ran the backtest, and a run re-read from
   * Supabase re-fetches the candles instead.
   */
  bars: BacktestBar[];
}

/** Columnar layout, because the loop touches one field across many bars, not one bar. */
function toBars(candles: Candle[]): Bars {
  const n = candles.length;
  const bars: Bars = {
    time: new Array<number>(n),
    open: new Array<number>(n),
    high: new Array<number>(n),
    low: new Array<number>(n),
    close: new Array<number>(n),
    volume: new Array<number>(n),
  };
  for (let i = 0; i < n; i += 1) {
    const c = candles[i]!;
    bars.time[i] = c[OPEN_TIME];
    bars.open[i] = c[OPEN];
    bars.high[i] = c[HIGH];
    bars.low[i] = c[LOW];
    bars.close[i] = c[CLOSE];
    bars.volume[i] = c[VOLUME];
  }
  return bars;
}

/**
 * Transpose the replay bars back into one object per bar, for the chart.
 *
 * Built from `Bars` rather than from `candles` on purpose, even though the two hold the
 * same numbers today. `Bars` is what the loop indexed and what every recorded bar index
 * counts against, so deriving the chart series from it makes index alignment a property
 * of the code rather than a coincidence that survives until someone makes `toBars` drop
 * a malformed bar.
 */
function toChartBars(bars: Bars): BacktestBar[] {
  const out = new Array<BacktestBar>(bars.time.length);
  for (let i = 0; i < bars.time.length; i += 1) {
    out[i] = {
      time: bars.time[i]!,
      open: bars.open[i]!,
      high: bars.high[i]!,
      low: bars.low[i]!,
      close: bars.close[i]!,
    };
  }
  return out;
}

const LONG_WORDS = /\b(long|buy|bull(ish)?|upside)\b/i;
const SHORT_WORDS = /\b(short|sell|bear(ish)?|downside)\b/i;

/**
 * The direction the strategy says it trades, or null if it does not say.
 *
 * Read from the entry actions first — "Enter long on the retest" is unambiguous — and
 * from the name and description second. A strategy naming both directions is trading
 * both, so it returns null and each condition group decides for itself.
 */
export function declaredDirection(strategy: StrategyRules): 1 | -1 | null {
  const fromActions = strategy.actions
    .filter((action) => action.kind === "entry")
    .map((action) => `${action.label} ${action.detail}`)
    .join(" ");
  const fromText = `${strategy.name} ${strategy.description}`;

  for (const text of [fromActions, fromText]) {
    const long = LONG_WORDS.test(text);
    const short = SHORT_WORDS.test(text);
    if (long !== short) return long ? 1 : -1;
  }
  return null;
}

export interface EntryGroup {
  conditions: CompiledCondition[];
  dir: 1 | -1;
}

/**
 * The direction each OR-group of entry rules trades: the strategy's declared direction
 * when it has one, else the group's own bias, else long (and the caller says so). Shared
 * with the live signal evaluator so a backtest and an alert can never disagree.
 */
export function resolveEntryGroups(
  strategy: StrategyRules,
  compiledGroups: CompiledCondition[][],
): { declared: 1 | -1 | null; groups: EntryGroup[] } {
  const declared: 1 | -1 | null = strategy.workflow
    ? strategy.workflow.setup.direction === "long"
      ? 1
      : -1
    : declaredDirection(strategy);
  const groups: EntryGroup[] = compiledGroups.map((conditions) => {
    if (declared) return { conditions, dir: declared };
    const bias = inferDirection(conditions);
    if (bias !== 0) return { conditions, dir: bias };
    return { conditions, dir: 1 };
  });
  return { declared, groups };
}

interface Position {
  dir: 1 | -1;
  entryIndex: number;
  entryFill: number;
  /** Moves with a trailing or breakeven rule, so it is not the original stop. */
  stop: number;
  /**
   * The stop as it stood at entry, kept because `stop` above does not stay put.
   *
   * Held as a field rather than recomputed as `entryFill - dir * stopDist` at exit
   * time so the recorded level and the level the position actually opened with come
   * from one assignment. The recomputation is algebraically identical right now, which
   * is exactly what makes it the kind of duplicate that stops being identical quietly.
   */
  initialStop: number;
  target: number;
  units: number;
  /** The original risk distance. R multiples stay anchored to it after trailing. */
  stopDist: number;
}

const MAX_ENTRY_DELAY_BARS = 3;

/** Why a position closed (FFB-011 / AC-009.5). */
export type ExitReason =
  | "stop"
  | "stop-same-bar-as-target"
  | "target"
  | "gap-through-stop"
  | "gap-through-target"
  | "time-exit"
  | "day-end"
  | "exit-rule"
  | "end-of-data";

export interface TradeDetail {
  id: string;
  exitReason: ExitReason;
  /** Lots or coins (contract mode); null when sizing was risk-normalised. */
  quantity: number | null;
  quantityUnit: "lot" | "coin" | null;
  baseUnits: number;
  /** Account money. */
  spreadAndSlippage: number;
  commission: number;
}

export function runBacktest(input: BacktestRunInput): BacktestRunResult {
  const { strategy, candles, instrument, initialCapital, riskPerTradePct } = input;

  if (candles.length < MIN_BARS) {
    throw new BacktestError(
      `Only ${candles.length} price bars were available for this period, which is too few to ` +
        `test a strategy against. Try a longer date range or a lower timeframe.`,
    );
  }
  if (!(initialCapital > 0)) {
    throw new BacktestError("Starting capital has to be greater than zero.");
  }
  if (!(riskPerTradePct > 0)) {
    throw new BacktestError("Risk per trade has to be greater than zero.");
  }

  /*
   * The price data is checked before a single indicator reads it, and nothing about it is
   * repaired — see `dataQuality.ts` for why repairing is the one option that is off the table.
   *
   * Deliberately after the three checks above rather than before them. A 12-bar series is
   * both too short and, quite often, malformed; "too few bars, try a longer range" is the
   * message that gets the trader to a working run, and it would be buried under a report
   * about bar 4 if the order were reversed.
   */
  const quality = inspectCandles(candles);
  if (quality.fatal.length) {
    throw new BacktestError(describeFatalFindings(quality.fatal));
  }

  const bars = toBars(candles);
  const n = bars.time.length;

  const inferred = instrumentSpec(input.contractSymbol ?? instrument);
  // AC-007.7: an instrument the cost table does not recognise must not silently take the
  // tightest (forex) preset. The trader has to state its spread and slippage.
  if (
    !inferred.classified &&
    (input.costs?.spread === undefined || input.costs?.slippage === undefined)
  ) {
    throw new BacktestError(
      `"${instrument}" is not an instrument FortaFlow has cost defaults for, so a spread and slippage ` +
        `would have to be guessed. Enter this instrument's spread and slippage to run it.`,
    );
  }
  const spec: InstrumentSpec = { ...inferred, ...input.costs };
  for (const key of ["spread", "slippage", "commissionRate"] as const) {
    if (!(Number.isFinite(spec[key]) && spec[key] >= 0)) {
      throw new BacktestError(
        `The ${key === "commissionRate" ? "commission" : key} cost must be a non-negative number.`,
      );
    }
  }

  const entryDelayBars = Math.trunc(input.execution?.entryDelayBars ?? 0);
  const skipEvery = input.execution?.skipEveryNthSignal ?? null;
  if (entryDelayBars < 0 || entryDelayBars > MAX_ENTRY_DELAY_BARS) {
    throw new BacktestError(`An entry delay must be between 0 and ${MAX_ENTRY_DELAY_BARS} bars.`);
  }
  if (skipEvery !== null && !(Number.isInteger(skipEvery) && skipEvery >= 2)) {
    throw new BacktestError(
      "Skipping every Nth signal needs N to be a whole number of at least 2.",
    );
  }

  // Sizing (FFB-009). Contract mode needs all three: an account, a registry contract and a
  // conversion; otherwise the legacy risk-normalised sizing runs and the money is indicative.
  const contractSymbol = input.contractSymbol ?? instrument;
  const contract = resolveContract(contractSymbol, input.productType);
  const conversion: ConversionRecord | null =
    contract && input.account ? conversionFor(contract, input.account) : null;
  const contractMode = Boolean(contract && conversion && conversion.kind !== "unavailable");
  const sizingReasons: string[] = [];
  if (!contractMode) {
    if (!input.account) sizingReasons.push("No account currency was given for this run.");
    if (!contract)
      sizingReasons.push(
        `"${instrument}" has no contract in instrument registry ${INSTRUMENT_REGISTRY_VERSION}, so lot size, step and minimum are unknown.`,
      );
    if (conversion?.kind === "unavailable")
      sizingReasons.push(
        `${conversion.source}, so money cannot be stated in ${input.account!.currency}.`,
      );
  }
  let declinedBelowMinimum = 0;
  let clampedToMaximum = 0;
  const realisedRiskPct: number[] = [];
  /** Quote -> account at a price: 1 in risk-normalised mode (legacy arithmetic, unchanged). */
  const toAccount = (price: number): number =>
    contractMode ? (quoteToAccount(conversion!, price) ?? Number.NaN) : 1;
  const cache = new SeriesCache(bars, spec.pipSize);

  const mtf = buildContexts(candles, strategy, spec.pipSize, input.timeframes);
  const entryRules = compileRules(strategy.entryConditions, cache, {
    instrument,
    contexts: mtf.contexts,
  });
  const exitRules = compileRules(strategy.exitConditions, cache, {
    instrument,
    contexts: mtf.contexts,
  });
  let workflow: CompiledWorkflow | null = null;
  if (strategy.workflow) {
    const executionTimeframe = input.timeframes
      ? timeframeFromMs(input.timeframes.executionMs)
      : null;
    if (!input.timeframes || !executionTimeframe) {
      throw new BacktestError(
        "This strategy is a staged setup → confluence → entry workflow, which needs the run's " +
          "bar length and market calendar. Neither was supplied, so nothing was run.",
      );
    }
    try {
      workflow = compileWorkflow({
        workflow: strategy.workflow,
        executionTimeframe,
        executionMs: input.timeframes.executionMs,
        cache,
        contexts: mtf.contexts,
        instrument,
      });
    } catch (error) {
      if (error instanceof WorkflowError) throw new BacktestError(error.message);
      throw error;
    }
  }
  const plan = buildExitPlan(strategy.risk);
  /*
   * Data caveats lead, ahead of the strategy notes, because they change how everything below
   * them should be read. A note saying a rule was untestable means the strategy needs an edit;
   * a note saying 40% of the bars were carried forward means the whole result is soft, and a
   * trader who reads that second has already formed a view.
   */
  const notes = [...quality.advisory.map((finding) => finding.message), ...plan.notes];

  if (!workflow && !entryRules.groups.length) {
    throw new BacktestError(
      strategy.entryConditions.length
        ? `None of this strategy's ${strategy.entryConditions.length} entry rules can be measured ` +
            `from price data, so there is nothing to test. Rules about order blocks, news or ` +
            `higher-timeframe context need a rule expressed in price, indicator or session terms ` +
            `alongside them.`
        : "This strategy has no entry rules yet, so there is nothing to backtest.",
    );
  }

  const { declared, groups } = resolveEntryGroups(strategy, entryRules.groups);

  if (workflow && strategy.entryConditions.length) {
    notes.push(
      "Entries came from the staged workflow (setup, confluence, entry trigger). The flat entry " +
        "rule list is kept for display only and was not evaluated on its own.",
    );
  }
  if (!declared && groups.some((g) => inferDirection(g.conditions) === 0)) {
    notes.push(
      "The strategy does not say whether it trades long or short, and its rules do not imply a " +
        "direction, so those rules were tested long. Add an entry action naming the direction to " +
        "remove the guess.",
    );
  }
  if (strategy.risk.maxConcurrentPositions > 1) {
    notes.push(
      `The strategy allows ${strategy.risk.maxConcurrentPositions} positions at once, but the ` +
        `engine holds one at a time — a signal arriving while a trade is open is ignored rather ` +
        `than added to it.`,
    );
  }
  /*
   * The run's risk-per-trade and the strategy's own can disagree, and until this note they
   * disagreed silently. `input.riskPerTradePct` is what sizes every position; the strategy's
   * `risk.riskPerTradePct` is what the strategy page and the AI coach quote back as its
   * risk. A strategy that says 0.5% tested at 1% is not the strategy the trader is reading
   * about, so the difference is stated rather than resolved — the run form's number is the
   * one the trader picked for this run and overriding it here would be the worse surprise.
   */
  if (
    strategy.risk.riskPerTradePct > 0 &&
    Math.abs(strategy.risk.riskPerTradePct - riskPerTradePct) > 1e-9
  ) {
    const ratio = riskPerTradePct / strategy.risk.riskPerTradePct;
    notes.push(
      `This run sized every position from ${riskPerTradePct}% of equity, not the ` +
        `${strategy.risk.riskPerTradePct}% this strategy declares. Size is risk divided by stop ` +
        `distance, so each trade was ${ratio.toFixed(2)}x the size the strategy's own setting ` +
        `would have given. Equity compounds between trades, so the P&L and the drawdown below ` +
        `do not simply scale by that ratio — comparing the two needs a second run. R multiples ` +
        `and the win rate are unaffected, unless the strategy caps its daily loss: that cap is ` +
        `measured against the day's starting equity, so a different position size can block a ` +
        `different set of days and change which trades exist at all.`,
    );
  }
  if (!inferred.classified) {
    notes.push(
      `"${instrument}" was not recognised as forex, an index, a metal, crypto or an equity, so ` +
        `forex costs and a 0.0001 pip size were assumed. Check the result against your broker's ` +
        `contract specification before trusting it.`,
    );
  }

  const atrSeries = cache.atr(plan.stop.kind === "atr" ? plan.stop.period : 14);
  const trailAtr = plan.trailAtr !== null ? cache.atr(14) : null;
  const swingLow = plan.stop.kind === "swing" ? cache.rollingLow(plan.stop.lookback) : null;
  const swingHigh = plan.stop.kind === "swing" ? cache.rollingHigh(plan.stop.lookback) : null;

  /** Half the spread plus slippage — the adverse amount applied to every fill, per side. */
  const perSideCost = spec.spread / 2 + spec.slippage;
  /**
   * A stop has to clear the round-trip cost by a sensible margin or the trade is all
   * friction: at a stop of one spread, risk-based sizing computes an enormous position
   * and a single tick of noise decides the outcome. Signals whose stop lands inside
   * this are declined and counted, rather than filled at a price no broker would give.
   */
  const minStopDistance = perSideCost * 4;

  /**
   * How far the stop sits from entry, in price.
   *
   * `fillIndex` is the bar the trade fills on, at its open. The signal that
   * produced it closed on the bar before, and that one-bar distinction decides
   * which index each series is read at — the two conventions differ:
   *
   *  - ATR is inclusive of its own bar: atr[k] is built from a true range that
   *    uses high[k] and low[k]. Read at the fill bar it would size the position
   *    from the very range the trade is about to trade through, so a volatile bar
   *    would hand the trade a wider stop and a smaller position *because* of the
   *    move it is about to catch. The entry price would be honest and the risk
   *    attached to it would not. So it is read at the signal bar: the last one
   *    whose range was genuinely known when the signal fired.
   *  - rollingLow/rollingHigh are already exclusive of their own bar: swingLow[k]
   *    spans [k - lookback, k - 1]. Read at the fill bar it covers exactly the
   *    bars that had closed before the fill, ending at the signal bar. Reading it
   *    one earlier would discard the most recent completed bar for nothing.
   *
   * Hence two names rather than one `i`. Both resolve to data available at the
   * moment of the signal; they just count from different ends.
   */
  function stopDistanceAt(fillIndex: number, entryFill: number, dir: 1 | -1): number {
    const signalIndex = fillIndex - 1;
    switch (plan.stop.kind) {
      case "pips":
        return plan.stop.pips * spec.pipSize;
      case "percent":
        return (entryFill * plan.stop.pct) / 100;
      case "atr": {
        const value = atrSeries[signalIndex];
        return value !== undefined && Number.isFinite(value) ? value * plan.stop.multiple : NaN;
      }
      case "swing": {
        const level = dir > 0 ? swingLow?.[fillIndex] : swingHigh?.[fillIndex];
        const distance =
          level === undefined ? NaN : dir > 0 ? entryFill - level : level - entryFill;
        if (Number.isFinite(distance) && distance > 0) return distance;
        // The swing point sits on the wrong side of entry, which happens when price
        // has already run past it. ATR is the fallback rather than skipping the trade,
        // because the strategy did ask for a stop and this is still a stop.
        const value = atrSeries[signalIndex];
        return value !== undefined && Number.isFinite(value) ? value * 1.5 : NaN;
      }
    }
  }

  function targetPriceFor(entryFill: number, dir: 1 | -1, stopDist: number): number {
    switch (plan.target.kind) {
      case "r":
        return entryFill + dir * stopDist * plan.target.multiple;
      case "pips":
        return entryFill + dir * plan.target.pips * spec.pipSize;
      case "percent":
        return entryFill * (1 + (dir * plan.target.pct) / 100);
    }
  }

  const trades: BacktestTrade[] = [];
  let equity = initialCapital;
  let position: Position | null = null;
  let pendingDir: 1 | -1 | null = null;
  /** Bar the pending signal closed on, and bars still to wait (stress entry delay). */
  let pendingSignalIndex = -1;
  let pendingWait = 0;
  let signalsSeen = 0;
  let signalsSkippedByVariant = 0;
  let signalsSkippedForCost = 0;
  const tradeDetails: TradeDetail[] = [];

  const dayOf = (ms: number) => Math.floor(ms / 86_400_000);
  let currentDay = dayOf(bars.time[0]!);
  let dayStartEquity = initialCapital;
  let dayBlocked = false;

  let peakMtm = initialCapital;
  let maxOpenDrawdownPct = 0;

  const sessionsFilter = strategy.sessions.length ? strategy.sessions : null;

  /** Close the open position at `price`, booking costs and recording the trade. */
  function closePosition(price: number, index: number, reason: ExitReason) {
    const p = position!;
    const exitFill = price - p.dir * perSideCost;
    const gross = p.dir * (exitFill - p.entryFill) * p.units;
    const commission = spec.commissionRate * p.units * (p.entryFill + exitFill);
    // Quote-currency P&L converted to the account at the exit (1 in risk-normalised mode).
    const rate = toAccount(exitFill);
    const pnl = (gross - commission) * rate;
    const round = (v: number) => Math.round(v * 100) / 100;
    tradeDetails.push({
      id: `bt-${p.entryIndex}-${index}`,
      exitReason: reason,
      quantity: contractMode ? Number((p.units / contract!.contractSize).toPrecision(12)) : null,
      quantityUnit: contractMode ? contract!.quantityUnit : null,
      baseUnits: p.units,
      // Spread and slippage paid on both fills, and commission, in account money.
      spreadAndSlippage: round(2 * perSideCost * p.units * rate),
      commission: round(commission * rate),
    });

    equity += pnl;
    /**
     * Both bars are the ones the fills happened on, not the ones that decided them.
     *
     * Entry: `p.entryIndex` is the bar the position opened at the open of; the signal
     * closed one bar earlier. Exit: `index` is the bar being managed in the loop, which
     * is the bar whose range hit the stop or target, or whose close an exit rule fired
     * on. In every path an exit is decided and filled on the same bar, so unlike the
     * entry there is no one-bar offset to correct for here — a stop-out prints on the
     * bar it was touched on. Getting the entry side wrong would draw every marker a bar
     * early and imply a fill at a price nobody could have traded at yet.
     */
    const entryTime = new Date(bars.time[p.entryIndex]!).toISOString();
    const exitTime = new Date(bars.time[index]!).toISOString();
    trades.push({
      id: `bt-${p.entryIndex}-${index}`,
      // Entry time, not exit. It is what the session and hour-of-day breakdowns are
      // asking about, and with one position at a time entry order equals exit order,
      // so the equity curve stays correctly sequenced either way.
      date: entryTime,
      instrument,
      direction: p.dir > 0 ? "long" : "short",
      entry: Number(p.entryFill.toFixed(spec.precision)),
      exit: Number(exitFill.toFixed(spec.precision)),
      rMultiple: Number(((p.dir * (exitFill - p.entryFill)) / p.stopDist).toFixed(2)),
      pnl: Number(pnl.toFixed(2)),
      session: primarySession(bars.time[p.entryIndex]!),
      // Chart fields. Same instant as `date` for the entry — one variable, so they
      // cannot drift apart.
      entryTime,
      exitTime,
      entryIndex: p.entryIndex,
      exitIndex: index,
      // Rounded to the instrument's precision like `entry` and `exit`, so a chart
      // plotting all four levels on one axis is not drawing a stop at ten decimal
      // places beside an entry at two. `units` is left raw — see the type.
      stopPrice: Number(p.initialStop.toFixed(spec.precision)),
      targetPrice: Number(p.target.toFixed(spec.precision)),
      units: p.units,
    });
    position = null;

    if (strategy.risk.maxDailyLossPct > 0 && dayStartEquity > 0) {
      const lossPct = ((dayStartEquity - equity) / dayStartEquity) * 100;
      if (lossPct >= strategy.risk.maxDailyLossPct) dayBlocked = true;
    }
  }

  // Start at 1: every crossing and previous-bar reference needs a bar behind it.
  for (let i = 1; i < n; i += 1) {
    const time = bars.time[i]!;
    const open = bars.open[i]!;
    const high = bars.high[i]!;
    const low = bars.low[i]!;
    const close = bars.close[i]!;

    if (dayOf(time) !== currentDay) {
      currentDay = dayOf(time);
      dayStartEquity = equity;
      dayBlocked = false;
    }

    // 1. Fill a signal from the previous bar's close, at this bar's open (or, in the
    // entry-delay stress variant, at the open `entryDelayBars` bars later).
    let entryBar = false;
    let filledNow = false;
    if (!position && pendingDir && pendingWait > 0) {
      pendingWait -= 1;
    } else if (!position && pendingDir) {
      filledNow = true;
      const dir = pendingDir;
      const signalIndex = pendingSignalIndex;
      signalsSeen += 1;
      const skipped = skipEvery !== null && signalsSeen % skipEvery === 0;
      const entryFill = open + dir * perSideCost;
      const stopDist = skipped ? Number.NaN : stopDistanceAt(i, entryFill, dir);
      let declineDetail: string | null = null;

      if (skipped) {
        signalsSkippedByVariant += 1;
        declineDetail = `Skipped by the stress variant (every ${skipEvery}th signal is not filled).`;
      } else if (Number.isFinite(stopDist) && stopDist >= minStopDistance) {
        let units = (equity * riskPerTradePct) / 100 / stopDist;
        if (contractMode) {
          const sized = sizePosition({
            contract: contract!,
            conversion: conversion!,
            equity,
            riskPct: riskPerTradePct,
            entryPrice: entryFill,
            stopDistance: stopDist,
          });
          if (sized.ok) {
            units = sized.baseUnits;
            if (sized.clampedToMaximum) clampedToMaximum += 1;
            realisedRiskPct.push((sized.riskAmount / equity) * 100);
          } else {
            units = Number.NaN;
            declinedBelowMinimum += 1;
            declineDetail = `Declined: ${sized.detail}.`;
          }
        }
        if (Number.isFinite(units) && units > 0) {
          const stop = entryFill - dir * stopDist;
          position = {
            dir,
            // `i`, not `i - 1`: this is the bar the fill happened on. The signal closed
            // on `i - 1` and is already gone by here. Every timestamp and index the
            // result reports for an entry derives from this field, so a chart marker
            // lands on the bar whose open was the fill price.
            entryIndex: i,
            entryFill,
            stop,
            initialStop: stop,
            target: targetPriceFor(entryFill, dir, stopDist),
            units,
            stopDist,
          };
          entryBar = true;
        }
      } else if (Number.isFinite(stopDist)) {
        signalsSkippedForCost += 1;
      }
      if (workflow) {
        // `position` was null on entry to this block, so it is set exactly when the fill opened.
        const opened = (position as Position | null) !== null;
        workflow.recordFill(
          signalIndex,
          opened,
          opened
            ? `Filled at the open of ${entryDelayBars ? `bar +${entryDelayBars + 1}` : "the next bar"} (${Number(entryFill.toFixed(spec.precision))}).`
            : (declineDetail ??
                (Number.isFinite(stopDist)
                  ? "Declined: the stop would sit inside the trading costs."
                  : "Declined: the stop distance could not be measured yet.")),
        );
      }
    }
    if (filledNow) pendingDir = null;

    // 2. Manage the open position against this bar.
    if (position) {
      const p = position;
      let exitPrice: number | null = null;
      let exitReason: ExitReason = "end-of-data";

      // A gap past a level fills at the open, not at the level. Skipped on the entry
      // bar, where the open *is* the entry price.
      if (!entryBar) {
        if (p.dir > 0 ? open <= p.stop : open >= p.stop) {
          exitPrice = open;
          exitReason = "gap-through-stop";
        } else if (p.dir > 0 ? open >= p.target : open <= p.target) {
          exitPrice = open;
          exitReason = "gap-through-target";
        }
      }

      if (exitPrice === null) {
        const stopHit = p.dir > 0 ? low <= p.stop : high >= p.stop;
        const targetHit = p.dir > 0 ? high >= p.target : low <= p.target;
        // Stop before target when the bar contains both — see rule 2 in the header.
        if (stopHit) {
          exitPrice = p.stop;
          exitReason = targetHit ? "stop-same-bar-as-target" : "stop";
        } else if (targetHit) {
          exitPrice = p.target;
          exitReason = "target";
        }
      }

      // Exits decided at the close, in the order a trader would apply them.
      if (exitPrice === null) {
        const heldBars = i - p.entryIndex;
        const nextTime = bars.time[i + 1];
        const dayEnds = nextTime === undefined || dayOf(nextTime) !== dayOf(time);
        const signalledOut = exitRules.groups.some((group) =>
          group.every((condition) => condition.test(i)),
        );

        if (plan.maxBars !== null && heldBars >= plan.maxBars) {
          exitPrice = close;
          exitReason = "time-exit";
        } else if (plan.exitAtDayEnd && dayEnds) {
          exitPrice = close;
          exitReason = "day-end";
        } else if (signalledOut) {
          exitPrice = close;
          exitReason = "exit-rule";
        } else if (i === n - 1) {
          exitReason = "end-of-data";
          // The data ran out with the trade still open. Closing at the last price is
          // the only honest option: dropping it would hide a loss that the strategy
          // was actually carrying at the end of the window.
          exitPrice = close;
        }
      }

      if (exitPrice !== null) {
        closePosition(exitPrice, i, exitReason);
      } else {
        // Stop management happens at the close, after this bar's range has been
        // tested against the stop it had on entry to the bar. Tightening first and
        // then testing would exit trades on the strength of a level the stop had not
        // reached yet.
        if (trailAtr) {
          const value = trailAtr[i];
          if (value !== undefined && Number.isFinite(value)) {
            const candidate = close - p.dir * value * plan.trailAtr!;
            p.stop = p.dir > 0 ? Math.max(p.stop, candidate) : Math.min(p.stop, candidate);
          }
        }
        if (plan.breakEvenAtR !== null) {
          const rNow = (p.dir * (close - p.entryFill)) / p.stopDist;
          if (rNow >= plan.breakEvenAtR) {
            p.stop = p.dir > 0 ? Math.max(p.stop, p.entryFill) : Math.min(p.stop, p.entryFill);
          }
        }
      }
    }

    // 3. Mark to market, so the reported drawdown includes open trades.
    const openPnl = position
      ? position.dir * (close - position.entryFill) * position.units * toAccount(close)
      : 0;
    const mtm = equity + openPnl;
    peakMtm = Math.max(peakMtm, mtm);
    if (peakMtm > 0) {
      maxOpenDrawdownPct = Math.max(maxOpenDrawdownPct, ((peakMtm - mtm) / peakMtm) * 100);
    }

    // 4. Look for a signal on this close, to be filled at the next open.
    if (workflow) {
      // The workflow is stepped on every bar, in or out of a trade, so invalidation and
      // expiry are tracked in real time; it only signals when an entry is possible.
      const sessionOk =
        !sessionsFilter || sessionsFilter.some((session) => inSession(time, session));
      const signal = workflow.step(i, {
        canEnter: !position && !pendingDir && !dayBlocked && sessionOk,
      });
      if (signal) {
        pendingDir = signal;
        pendingSignalIndex = i;
        pendingWait = entryDelayBars;
      }
    } else if (!position && !pendingDir && !dayBlocked) {
      const sessionOk =
        !sessionsFilter || sessionsFilter.some((session) => inSession(time, session));
      if (sessionOk) {
        for (const group of groups) {
          if (group.conditions.every((condition) => condition.test(i))) {
            pendingDir = group.dir;
            pendingSignalIndex = i;
            pendingWait = entryDelayBars;
            break;
          }
        }
      }
    }
  }

  const metrics = computeMetrics(trades, initialCapital, input.periodStart, input.periodEnd);

  if (!contractMode) {
    notes.push(
      `Money values in this run are indicative: ${sizingReasons.join(" ")} Positions were sized as ` +
        `risk divided by stop distance, so R multiples, win rate and percentage returns are ` +
        `meaningful, but quantities are not real lot sizes and P&L is in ${contract?.quote ?? "the instrument's quote currency"} treated as the account currency.`,
    );
  }
  if (declinedBelowMinimum > 0) {
    notes.push(
      `${declinedBelowMinimum} signal${declinedBelowMinimum === 1 ? " was" : "s were"} declined because the risk-based size was below the contract's minimum quantity or order value. Rounding up would have risked more than the run's risk per trade.`,
    );
  }
  if (clampedToMaximum > 0) {
    notes.push(
      `${clampedToMaximum} position${clampedToMaximum === 1 ? " was" : "s were"} capped at the contract's maximum quantity, so ${clampedToMaximum === 1 ? "it" : "they"} risked less than the run's risk per trade.`,
    );
  }
  if (entryDelayBars || skipEvery !== null) {
    notes.push(
      `Stress variant of the fill model: ${entryDelayBars ? `entries filled ${entryDelayBars} bar${entryDelayBars === 1 ? "" : "s"} later than normal` : ""}${entryDelayBars && skipEvery !== null ? "; " : ""}${skipEvery !== null ? `every ${skipEvery}th signal not filled (${signalsSkippedByVariant} skipped)` : ""}.`,
    );
  }

  const sizing: SizingRecord = {
    version: SIZING_VERSION,
    mode: contractMode ? "contract" : "risk-normalised",
    indicative: !contractMode,
    reasons: sizingReasons,
    accountCurrency: input.account?.currency ?? null,
    accountCurrencySource: input.account?.currencySource ?? null,
    conversion,
    contract: contract
      ? {
          symbol: contract.symbol,
          specVersion: contract.specVersion,
          registryVersion: INSTRUMENT_REGISTRY_VERSION,
        }
      : null,
    rounding: contractMode ? "floor-to-quantity-step" : "none",
    declinedBelowMinimum,
    clampedToMaximum,
    actualRiskPct: realisedRiskPct.length
      ? {
          min: Math.round(Math.min(...realisedRiskPct) * 1e4) / 1e4,
          max: Math.round(Math.max(...realisedRiskPct) * 1e4) / 1e4,
          mean:
            Math.round(
              (realisedRiskPct.reduce((a, b) => a + b, 0) / realisedRiskPct.length) * 1e4,
            ) / 1e4,
        }
      : null,
  };

  const directions = new Set(trades.map((trade) => trade.direction));
  const declaredSet = new Set(groups.map((group) => (group.dir > 0 ? "long" : "short")));
  const direction =
    (directions.size === 1 ? [...directions][0] : undefined) ??
    (declaredSet.size === 1 ? ([...declaredSet][0] as "long" | "short") : "both");

  return {
    trades,
    metrics,
    equityCurve: buildEquityCurve(trades, initialCapital),
    rDistribution: buildRDistribution(trades),
    sessionBreakdown: buildSessionBreakdown(trades),
    bars: toChartBars(bars),
    diagnostics: {
      barsTested: n,
      firstBar: new Date(bars.time[0]!).toISOString(),
      lastBar: new Date(bars.time[n - 1]!).toISOString(),
      engineVersion: ENGINE_VERSION,
      direction: direction as "long" | "short" | "both",
      rulesTested: workflow
        ? workflow.rulesTested
        : entryRules.groups.map((group) => group.map((condition) => condition.label).join(" AND ")),
      skippedConditions: [...entryRules.skipped, ...exitRules.skipped],
      notes,
      costSummary: describeCosts(instrument, spec),
      exitSummary: describeExitPlan(plan),
      maxOpenDrawdownPct: Math.round(maxOpenDrawdownPct * 10) / 10,
      signalsSkippedForCost,
      ...(mtf.provenance.length ? { timeframes: mtf.provenance } : {}),
      ...(workflow ? { workflow: workflow.provenance() } : {}),
      instrumentContract: contract ? { ...contract } : null,
      sizing,
      costModel: costModelRecord(contractSymbol, spec, input.costSources),
      fillModel: fillModelRecord({
        entryDelayBars,
        skipEveryNthSignal: skipEvery,
      }),
      input: fingerprintCandles(candles),
      dataQuality: dataQualityRecord(quality),
      metricAudit: auditMetrics({
        metrics,
        trades,
        initialCapital,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        moneyIndicative: !contractMode,
      }),
      ...(signalsSkippedByVariant ? { signalsSkippedByVariant } : {}),
      tradeDetails,
    },
  };
}

/**
 * Higher-timeframe contexts for every timeframe a condition names, aggregated from the
 * execution bars on the market's calendar. Pure and deterministic.
 */
export function buildContexts(
  candles: Candle[],
  strategy: StrategyRules,
  pipSize: number,
  timeframes: BacktestRunInput["timeframes"],
): { contexts: Map<string, TimeframeContextData>; provenance: TimeframeProvenance[] } {
  const contexts = new Map<string, TimeframeContextData>();
  const provenance: TimeframeProvenance[] = [];
  const wanted = new Map<string, Set<number>>();
  for (const c of [...strategy.entryConditions, ...strategy.exitConditions]) {
    if (!c.timeframe) continue;
    const set = wanted.get(c.timeframe) ?? new Set<number>();
    set.add(c.offset ?? 0);
    wanted.set(c.timeframe, set);
  }
  if (strategy.workflow && timeframes) {
    for (const tf of workflowTimeframes(strategy.workflow)) {
      // The execution timeframe is read directly from the execution bars.
      if (TIMEFRAMES_MS[tf] <= timeframes.executionMs) continue;
      const set = wanted.get(tf) ?? new Set<number>();
      set.add(0);
      wanted.set(tf, set);
    }
  }
  if (!wanted.size || !timeframes) return { contexts, provenance };
  for (const [tf, offsets] of wanted) {
    let htf;
    try {
      htf = aggregate(candles, timeframes.executionMs, tf as Timeframe, timeframes.calendar);
    } catch (error) {
      if (error instanceof MtfError) continue; // reported as "not available" by the compiler
      throw error;
    }
    if (strategy.workflow && !htf.some((b) => b.complete)) {
      // A staged stage on this timeframe would never see a bar: the run is blocked rather
      // than reported as a strategy that simply never traded.
      throw new BacktestError(
        `No complete ${tf} bar could be built from this run's data, so the staged workflow ` +
          `cannot be evaluated. Use a longer date range.`,
      );
    }
    const cache = new SeriesCache(toBars(htfCandles(htf)), pipSize);
    const memo = new Map<number, Int32Array>();
    contexts.set(tf, {
      cache,
      complete: htf.map((b) => b.complete),
      closeTime: htf.map((b) => b.closeTime),
      asOf: (offset) => {
        let hit = memo.get(offset);
        if (!hit) {
          hit = alignAsOf(candles, timeframes.executionMs, htf, offset);
          memo.set(offset, hit);
        }
        return hit;
      },
    });
    const complete = htf.filter((b) => b.complete).length;
    provenance.push({
      timeframe: tf,
      calendar: timeframes.calendar,
      aggregation: "aggregated from the execution bars",
      alignment: "completed bars only: the latest bar closed at or before the decision bar's close",
      offsets: [...offsets].sort((a, b) => a - b),
      bars: htf.length,
      completeBars: complete,
      incompleteBars: htf.length - complete,
      firstBar: htf.length ? new Date(htf[0]!.time).toISOString() : null,
      lastBar: htf.length ? new Date(htf[htf.length - 1]!.time).toISOString() : null,
    });
  }
  return { contexts, provenance };
}
