/**
 * The one place the engine is called from (tests/architecture/version-attribution.test.ts).
 *
 * Every runner — the market-data backtest, personal-dataset backtests and the Binance
 * Vision personal path — hands its rules here. What this adds to `runBacktest`:
 *
 *  - Multi-timeframe and staged strategies need the execution bar length and the market
 *    calendar the higher-timeframe bars are built on. They are derived here from the
 *    run's own interval and the instrument's product, never from the strategy, and a
 *    product without a modelled calendar is refused rather than given the wrong one.
 *  - A staged strategy's entry trigger runs on the execution bars, so the run's interval
 *    must be the strategy's timeframe: lower-timeframe bars are not invented and higher
 *    ones would silently change every stage's meaning.
 */
import type { StrategyDefinition, Timeframe } from "../types";
import { TIMEFRAMES, timeframeFromMs, type MarketCalendar } from "./calendar";
import {
  BacktestError,
  runBacktest,
  type BacktestRunInput,
  type BacktestRunResult,
  type StrategyRules,
} from "./engine";
import { instrumentSpec } from "./instrument";
import { rulesOfVersion } from "./versionRules";

export { rulesOfVersion };

/** True when the rules read any timeframe other than the execution bars. */
export function needsTimeframes(
  rules: Pick<StrategyRules, "entryConditions" | "exitConditions" | "workflow">,
): boolean {
  return (
    Boolean(rules.workflow) ||
    [...rules.entryConditions, ...rules.exitConditions].some((c) => Boolean(c.timeframe))
  );
}

/**
 * The calendar higher-timeframe bars are aggregated on. FX follows the New York 17:00 roll
 * and weekend closure; crypto is continuous UTC. Anything else is not modelled yet.
 */
export function calendarForRun(instrument: string, productType?: string): MarketCalendar | null {
  if (productType === "fx_spot") return "fx-newyork";
  if (productType && ["spot", "linear_perpetual", "inverse_perpetual"].includes(productType))
    return "crypto-utc";
  const assetClass = instrumentSpec(instrument).assetClass;
  if (assetClass === "forex" || assetClass === "forex-jpy") return "fx-newyork";
  if (assetClass === "crypto") return "crypto-utc";
  return null;
}

export interface ReplayInput extends Omit<BacktestRunInput, "strategy" | "timeframes"> {
  rules: StrategyRules;
  /** The run's bar length (the execution timeframe). */
  executionMs: number;
  /** The strategy's declared timeframe, when known (a version's stored timeframe). */
  strategyTimeframe?: Timeframe;
  /** The data's product type, when known (personal datasets carry it). */
  productType?: string;
}

export function replayRules(input: ReplayInput): BacktestRunResult {
  const { rules, executionMs, strategyTimeframe, productType, ...rest } = input;
  let timeframes: BacktestRunInput["timeframes"];
  if (needsTimeframes(rules)) {
    const calendar = calendarForRun(rest.instrument, productType);
    if (!calendar) {
      throw new BacktestError(
        `"${rest.instrument}" has no modelled market calendar, so higher-timeframe bars cannot be ` +
          `built for it. Multi-timeframe and staged strategies run on FX and crypto data.`,
      );
    }
    const runTf = timeframeFromMs(executionMs);
    if (rules.workflow && strategyTimeframe && runTf !== strategyTimeframe) {
      throw new BacktestError(
        `This staged strategy executes on ${TIMEFRAMES[strategyTimeframe].label} bars, but the run ` +
          `has ${runTf ? TIMEFRAMES[runTf].label : `${executionMs / 60_000}-minute`} bars. Run it on ` +
          `${strategyTimeframe} data; bars are never resampled to fit.`,
      );
    }
    timeframes = { executionMs, calendar };
  }
  return runBacktest({
    ...rest,
    strategy: rules,
    ...(productType ? { productType } : {}),
    ...(timeframes ? { timeframes } : {}),
  });
}

/** A version's stored definition, replayed: the rules are exactly that snapshot's. */
export function replayDefinition(
  definition: StrategyDefinition,
  input: Omit<ReplayInput, "rules" | "strategyTimeframe">,
): BacktestRunResult {
  return replayRules({
    ...input,
    rules: rulesOfVersion(definition),
    strategyTimeframe: definition.timeframe,
  });
}
