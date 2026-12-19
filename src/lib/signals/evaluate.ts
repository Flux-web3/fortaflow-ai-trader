/**
 * Live signal evaluation: "did this strategy's entry rule fire on the bar that just closed?"
 *
 * This is the backtest engine's own entry logic run without positions, sizing or fills, so
 * an alert and a backtest of the same strategy on the same bars can never disagree about
 * where the rule fired. Everything it reads is shared with `runBacktest`:
 *   - the same data-quality gate (`inspectCandles`), refusing what the engine refuses;
 *   - the same higher-timeframe contexts (`buildContexts`), built only from completed
 *     higher-timeframe bars aligned at or before the decision bar's close (no look-ahead);
 *   - the same rule compiler (`compileRules`) and direction rules (`resolveEntryGroups`);
 *   - the same staged workflow (`compileWorkflow`) for setup -> confluence -> trigger.
 *
 * DIFFERENCES FROM A BACKTEST, ON PURPOSE
 *   - No position is held, so a rule that fires while a backtest would already be in a
 *     trade is still reported. A signal is "your rule's conditions held on this close",
 *     not "the engine would have opened a trade here".
 *   - The daily loss cap is not applied (there is no P&L without trades).
 *   - Sessions still filter: a strategy that trades only London is never reported outside it.
 *
 * CALLER CONTRACT
 *   `candles` must hold CLOSED execution bars only, oldest first. Passing the bar that is
 *   still forming would let a rule fire on a price that can still change. `closedBarsOnly`
 *   trims it for you given the current time.
 *
 * This is a statement that the user's own rules held, not advice to buy or sell.
 */
import type { Candle } from "../marketData/types";
import type { MarketCalendar } from "../backtest/calendar";
import { timeframeFromMs } from "../backtest/calendar";
import { describeFatalFindings, inspectCandles } from "../backtest/dataQuality";
import {
  BacktestError,
  buildContexts,
  ENGINE_VERSION,
  resolveEntryGroups,
  type StrategyRules,
} from "../backtest/engine";
import { instrumentSpec } from "../backtest/instrument";
import { compileRules, inSession, SeriesCache, type Bars } from "../backtest/rules";
import { compileWorkflow, WorkflowError } from "../backtest/workflow";
import type { SkippedCondition } from "../types";

export const SIGNALS_VERSION = "1.0.0";

export interface SignalEvaluationInput {
  strategy: StrategyRules;
  /** Closed execution bars, oldest first: [openTime, open, high, low, close, volume]. */
  candles: Candle[];
  /** The instrument the bars are for, e.g. "BTC/USDT" or "EUR/USD". */
  instrument: string;
  /** Execution bar length and market calendar; needed for any higher-timeframe rule. */
  timeframes: { executionMs: number; calendar: MarketCalendar };
  /** Price increment used by pip-based rules. Defaults to the engine's instrument table. */
  pipSize?: number;
  /**
   * Report only signals decided on bars that opened at or after this time (ms). Earlier
   * bars are still evaluated, because indicators and staged workflows need their history.
   * Typical live use: the open time of the bar that just closed.
   */
  reportFrom?: number;
}

export interface Signal {
  /** Index into `candles` of the bar whose close decided the signal. */
  index: number;
  /** That bar's open time (ms). */
  barOpenTime: number;
  /** The instant the signal became known: that bar's close (ms). */
  decidedAt: number;
  direction: "long" | "short";
  /** "rules": a flat entry rule group; "workflow": a staged setup -> trigger workflow. */
  source: "rules" | "workflow";
  /** The rules that held, restated the way they were tested. Empty for workflows. */
  rules: string[];
}

export interface SignalEvaluationResult {
  engineVersion: string;
  signalsVersion: string;
  signals: Signal[];
  /** Rules the engine could not measure from price data; they never fire. */
  skipped: SkippedCondition[];
  /** Plain-language caveats the user should see next to any alert. */
  notes: string[];
}

export class SignalError extends Error {
  override name = "SignalError";
}

/** Drop any bar that has not closed by `now` (ms). Safe to call on already-closed data. */
export function closedBarsOnly(candles: Candle[], executionMs: number, now: number): Candle[] {
  let end = candles.length;
  while (end > 0 && candles[end - 1]![0] + executionMs > now) end -= 1;
  return end === candles.length ? candles : candles.slice(0, end);
}

function toBars(candles: Candle[]): Bars {
  return {
    time: candles.map((c) => c[0]),
    open: candles.map((c) => c[1]),
    high: candles.map((c) => c[2]),
    low: candles.map((c) => c[3]),
    close: candles.map((c) => c[4]),
    volume: candles.map((c) => c[5]),
  };
}

export function evaluateSignals(input: SignalEvaluationInput): SignalEvaluationResult {
  const { strategy, candles, instrument, timeframes } = input;
  if (!candles.length) throw new SignalError("No closed bars were supplied.");
  const executionTimeframe = timeframeFromMs(timeframes.executionMs);
  if (!executionTimeframe) {
    throw new SignalError(
      `${timeframes.executionMs / 60_000}-minute bars are not a timeframe the engine supports.`,
    );
  }
  const quality = inspectCandles(candles);
  if (quality.fatal.length) throw new SignalError(describeFatalFindings(quality.fatal));

  const pipSize = input.pipSize ?? instrumentSpec(instrument).pipSize;
  const cache = new SeriesCache(toBars(candles), pipSize);
  let mtf;
  try {
    mtf = buildContexts(candles, strategy, pipSize, timeframes);
  } catch (error) {
    if (error instanceof BacktestError) throw new SignalError(error.message);
    throw error;
  }
  const entryRules = compileRules(strategy.entryConditions, cache, {
    instrument,
    contexts: mtf.contexts,
  });
  const notes = quality.advisory.map((finding) => finding.message);

  let workflow = null;
  if (strategy.workflow) {
    try {
      workflow = compileWorkflow({
        workflow: strategy.workflow,
        executionTimeframe,
        executionMs: timeframes.executionMs,
        cache,
        contexts: mtf.contexts,
        instrument,
      });
    } catch (error) {
      if (error instanceof WorkflowError) throw new SignalError(error.message);
      throw error;
    }
  } else if (!entryRules.groups.length) {
    throw new SignalError(
      strategy.entryConditions.length
        ? "None of this strategy's entry rules can be measured from price data, so it can never fire."
        : "This strategy has no entry rules yet, so it can never fire.",
    );
  }

  const { declared, groups } = resolveEntryGroups(strategy, entryRules.groups);
  if (!workflow && !declared && groups.some((g) => g.conditions.every((c) => c.bias === 0))) {
    notes.push(
      "The strategy does not say whether it trades long or short, and some rules do not imply a " +
        "direction, so those are reported as long. Name the direction to remove the guess.",
    );
  }
  if (mtf.provenance.some((p) => p.incompleteBars > 0)) {
    notes.push("Some higher-timeframe bars had missing data and were never used for a decision.");
  }

  const sessions = strategy.sessions.length ? strategy.sessions : null;
  const from = input.reportFrom ?? -Infinity;
  const signals: Signal[] = [];
  for (let i = 0; i < candles.length; i += 1) {
    const time = candles[i]![0];
    const sessionOk = !sessions || sessions.some((s) => inSession(time, s));
    let fired: Omit<Signal, "index" | "barOpenTime" | "decidedAt"> | null = null;
    if (workflow) {
      // Stepped on every bar so invalidation and expiry track in real time.
      const dir = workflow.step(i, { canEnter: sessionOk });
      if (dir) fired = { direction: dir > 0 ? "long" : "short", source: "workflow", rules: [] };
    } else if (sessionOk) {
      for (const group of groups) {
        if (group.conditions.every((c) => c.test(i))) {
          fired = {
            direction: group.dir > 0 ? "long" : "short",
            source: "rules",
            rules: group.conditions.map((c) => c.label),
          };
          break;
        }
      }
    }
    if (fired && time >= from) {
      signals.push({
        index: i,
        barOpenTime: time,
        decidedAt: time + timeframes.executionMs,
        ...fired,
      });
    }
  }

  return {
    engineVersion: ENGINE_VERSION,
    signalsVersion: SIGNALS_VERSION,
    signals,
    skipped: entryRules.skipped,
    notes,
  };
}
