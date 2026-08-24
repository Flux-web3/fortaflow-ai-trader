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
 * declared or inferred. A profit factor with no provenance is a rumour; the UI shows
 * these next to the number.
 *
 * Pure by construction: types and sibling modules only. No fetch, no Supabase, no
 * DOM, no clock. That is what lets the same code run in the browser tab now and in a
 * queue worker later, and it is what makes it testable without a network.
 */

import type {
  BacktestDiagnostics,
  BacktestTrade,
  EquityPoint,
  RBucket,
  RiskRules,
  Session,
  StrategyAction,
  StrategyCondition,
} from "../types";
import type { Candle } from "../marketData/types";
import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME, VOLUME } from "../marketData/types";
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
} from "./rules";

export type { BacktestDiagnostics } from "../types";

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
}

export interface BacktestRunResult {
  trades: BacktestTrade[];
  metrics: ExtendedMetrics;
  equityCurve: EquityPoint[];
  rDistribution: RBucket[];
  sessionBreakdown: { session: Session; trades: number; winRate: number; netR: number }[];
  diagnostics: BacktestDiagnostics;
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

const LONG_WORDS = /\b(long|buy|bull(ish)?|upside)\b/i;
const SHORT_WORDS = /\b(short|sell|bear(ish)?|downside)\b/i;

/**
 * The direction the strategy says it trades, or null if it does not say.
 *
 * Read from the entry actions first — "Enter long on the retest" is unambiguous — and
 * from the name and description second. A strategy naming both directions is trading
 * both, so it returns null and each condition group decides for itself.
 */
function declaredDirection(strategy: StrategyRules): 1 | -1 | null {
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

interface EntryGroup {
  conditions: CompiledCondition[];
  dir: 1 | -1;
}

interface Position {
  dir: 1 | -1;
  entryIndex: number;
  entryFill: number;
  /** Moves with a trailing or breakeven rule, so it is not the original stop. */
  stop: number;
  target: number;
  units: number;
  /** The original risk distance. R multiples stay anchored to it after trailing. */
  stopDist: number;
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

  const bars = toBars(candles);
  const n = bars.time.length;

  const inferred = instrumentSpec(instrument);
  const spec: InstrumentSpec = { ...inferred, ...input.costs };
  const cache = new SeriesCache(bars, spec.pipSize);

  const entryRules = compileRules(strategy.entryConditions, cache, { instrument });
  const exitRules = compileRules(strategy.exitConditions, cache, { instrument });
  const plan = buildExitPlan(strategy.risk);
  const notes = [...plan.notes];

  if (!entryRules.groups.length) {
    throw new BacktestError(
      strategy.entryConditions.length
        ? `None of this strategy's ${strategy.entryConditions.length} entry rules can be measured ` +
            `from price data, so there is nothing to test. Rules about order blocks, news or ` +
            `higher-timeframe context need a rule expressed in price, indicator or session terms ` +
            `alongside them.`
        : "This strategy has no entry rules yet, so there is nothing to backtest.",
    );
  }

  const declared = declaredDirection(strategy);
  const groups: EntryGroup[] = entryRules.groups.map((conditions) => {
    if (declared) return { conditions, dir: declared };
    const bias = inferDirection(conditions);
    if (bias !== 0) return { conditions, dir: bias };
    return { conditions, dir: 1 };
  });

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
  let signalsSkippedForCost = 0;

  const dayOf = (ms: number) => Math.floor(ms / 86_400_000);
  let currentDay = dayOf(bars.time[0]!);
  let dayStartEquity = initialCapital;
  let dayBlocked = false;

  let peakMtm = initialCapital;
  let maxOpenDrawdownPct = 0;

  const sessionsFilter = strategy.sessions.length ? strategy.sessions : null;

  /** Close the open position at `price`, booking costs and recording the trade. */
  function closePosition(price: number, index: number) {
    const p = position!;
    const exitFill = price - p.dir * perSideCost;
    const gross = p.dir * (exitFill - p.entryFill) * p.units;
    const commission = spec.commissionRate * p.units * (p.entryFill + exitFill);
    const pnl = gross - commission;

    equity += pnl;
    trades.push({
      id: `bt-${p.entryIndex}-${index}`,
      // Entry time, not exit. It is what the session and hour-of-day breakdowns are
      // asking about, and with one position at a time entry order equals exit order,
      // so the equity curve stays correctly sequenced either way.
      date: new Date(bars.time[p.entryIndex]!).toISOString(),
      instrument,
      direction: p.dir > 0 ? "long" : "short",
      entry: Number(p.entryFill.toFixed(spec.precision)),
      exit: Number(exitFill.toFixed(spec.precision)),
      rMultiple: Number(((p.dir * (exitFill - p.entryFill)) / p.stopDist).toFixed(2)),
      pnl: Number(pnl.toFixed(2)),
      session: primarySession(bars.time[p.entryIndex]!),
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

    // 1. Fill a signal from the previous bar's close, at this bar's open.
    let entryBar = false;
    if (!position && pendingDir) {
      const dir = pendingDir;
      const entryFill = open + dir * perSideCost;
      const stopDist = stopDistanceAt(i, entryFill, dir);

      if (Number.isFinite(stopDist) && stopDist >= minStopDistance) {
        const units = (equity * riskPerTradePct) / 100 / stopDist;
        if (Number.isFinite(units) && units > 0) {
          position = {
            dir,
            entryIndex: i,
            entryFill,
            stop: entryFill - dir * stopDist,
            target: targetPriceFor(entryFill, dir, stopDist),
            units,
            stopDist,
          };
          entryBar = true;
        }
      } else if (Number.isFinite(stopDist)) {
        signalsSkippedForCost += 1;
      }
    }
    pendingDir = null;

    // 2. Manage the open position against this bar.
    if (position) {
      const p = position;
      let exitPrice: number | null = null;

      // A gap past a level fills at the open, not at the level. Skipped on the entry
      // bar, where the open *is* the entry price.
      if (!entryBar) {
        if (p.dir > 0 ? open <= p.stop : open >= p.stop) exitPrice = open;
        else if (p.dir > 0 ? open >= p.target : open <= p.target) exitPrice = open;
      }

      if (exitPrice === null) {
        const stopHit = p.dir > 0 ? low <= p.stop : high >= p.stop;
        const targetHit = p.dir > 0 ? high >= p.target : low <= p.target;
        // Stop before target when the bar contains both — see rule 2 in the header.
        if (stopHit) exitPrice = p.stop;
        else if (targetHit) exitPrice = p.target;
      }

      // Exits decided at the close, in the order a trader would apply them.
      if (exitPrice === null) {
        const heldBars = i - p.entryIndex;
        const nextTime = bars.time[i + 1];
        const dayEnds = nextTime === undefined || dayOf(nextTime) !== dayOf(time);
        const signalledOut = exitRules.groups.some((group) =>
          group.every((condition) => condition.test(i)),
        );

        if (plan.maxBars !== null && heldBars >= plan.maxBars) exitPrice = close;
        else if (plan.exitAtDayEnd && dayEnds) exitPrice = close;
        else if (signalledOut) exitPrice = close;
        else if (i === n - 1) {
          // The data ran out with the trade still open. Closing at the last price is
          // the only honest option: dropping it would hide a loss that the strategy
          // was actually carrying at the end of the window.
          exitPrice = close;
        }
      }

      if (exitPrice !== null) {
        closePosition(exitPrice, i);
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
    const openPnl = position ? position.dir * (close - position.entryFill) * position.units : 0;
    const mtm = equity + openPnl;
    peakMtm = Math.max(peakMtm, mtm);
    if (peakMtm > 0) {
      maxOpenDrawdownPct = Math.max(maxOpenDrawdownPct, ((peakMtm - mtm) / peakMtm) * 100);
    }

    // 4. Look for a signal on this close, to be filled at the next open.
    if (!position && !dayBlocked) {
      const sessionOk =
        !sessionsFilter || sessionsFilter.some((session) => inSession(time, session));
      if (sessionOk) {
        for (const group of groups) {
          if (group.conditions.every((condition) => condition.test(i))) {
            pendingDir = group.dir;
            break;
          }
        }
      }
    }
  }

  const metrics = computeMetrics(trades, initialCapital, input.periodStart, input.periodEnd);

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
    diagnostics: {
      barsTested: n,
      firstBar: new Date(bars.time[0]!).toISOString(),
      lastBar: new Date(bars.time[n - 1]!).toISOString(),
      direction: direction as "long" | "short" | "both",
      rulesTested: entryRules.groups.map((group) =>
        group.map((condition) => condition.label).join(" AND "),
      ),
      skippedConditions: [...entryRules.skipped, ...exitRules.skipped],
      notes,
      costSummary: describeCosts(instrument, spec),
      exitSummary: describeExitPlan(plan),
      maxOpenDrawdownPct: Math.round(maxOpenDrawdownPct * 10) / 10,
      signalsSkippedForCost,
    },
  };
}
