/**
 * Deterministic price series for the backtest engine's tests.
 *
 * Synthetic and hand-shaped rather than recorded or random, for one reason: every
 * assertion in `engine.test.ts` names the exact bar a signal fires on and the exact
 * bar the trade fills on. A random walk makes that unknowable, and a recorded series
 * makes it a research exercise per test. Here the warm-up is flat by construction, so
 * the true range of every bar before the interesting one is the same number and the
 * ATR at the signal bar is a value the test can state.
 *
 * THE SHAPE EVERY SERIES SHARES
 * Forty flat bars at `BASE` (1990), then one bar whose close clears `TRIGGER` (2000),
 * then the bars each test cares about. `Price crosses_above 2000` therefore fires on
 * exactly one bar — index `CROSS_INDEX` — and the trade fills at the open of
 * `FILL_INDEX`. Every series then stays on one side of 2000 so it never crosses twice
 * and no test has to reason about a second trade it did not ask for.
 *
 * Forty bars of warm-up is not arbitrary: ATR(14) is undefined for the first fourteen
 * and the engine refuses fewer than fifty bars in total, so the flat region has to
 * carry both.
 *
 * WHY GOLD
 * `XAUUSD` classifies as a metal, which gives a 0.01 pip size and — more usefully — a
 * price near 2000 where a hand-written 100-point spike is legible. The costs are
 * overridden to zero in `NO_COSTS` so a fill price is an exact number rather than a
 * number plus half a spread; the cost arithmetic gets its own test that puts them back.
 */

import type { BacktestRunInput, StrategyRules } from "../../src/lib/backtest/engine.ts";
import type { InstrumentSpec } from "../../src/lib/backtest/instrument.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";
import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME } from "../../src/lib/marketData/types.ts";
import type { RiskRules, StrategyCondition } from "../../src/lib/types/index.ts";

/** One bar, in the order a human writes it rather than the tuple order. */
export interface BarSpec {
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export const START_MS = Date.UTC(2024, 0, 1, 0, 0, 0);
export const HOUR_MS = 3_600_000;

/** The flat warm-up price, and the level the entry rule watches. */
export const BASE = 1990;
export const TRIGGER = 2000;

/** Half the height of a flat bar, so a flat bar's true range is exactly `2 * WICK`. */
export const WICK = 0.5;

/** Bars of flat warm-up before anything happens. */
export const WARMUP = 40;
/** The bar whose close clears `TRIGGER`. The signal is evaluated here. */
export const CROSS_INDEX = WARMUP;
/** The bar the trade fills on, at its open. One after the signal — that is the rule. */
export const FILL_INDEX = WARMUP + 1;

export function toCandles(specs: BarSpec[], startMs = START_MS, stepMs = HOUR_MS): Candle[] {
  return specs.map((spec, i): Candle => [
    startMs + i * stepMs,
    spec.open,
    spec.high,
    spec.low,
    spec.close,
    spec.volume ?? 1_000,
  ]);
}

/**
 * `count` identical bars at `price`.
 *
 * Open equals close equals `price`, so the true range is `2 * WICK` on every one of
 * them and Wilder's ATR converges to exactly that. It is what lets a test say "the ATR
 * at the signal bar is (13 x 1.0 + this bar's range) / 14" and be right.
 */
export function flat(price: number, count = 1): BarSpec[] {
  return Array.from({ length: count }, () => ({
    open: price,
    high: price + WICK,
    low: price - WICK,
    close: price,
  }));
}

/** The bar that carries the close above `TRIGGER`, with a range a test can override. */
export function crossBar(overrides: Partial<BarSpec> = {}): BarSpec {
  return { open: BASE, high: TRIGGER + 1.5, low: BASE - WICK, close: TRIGGER + 1, ...overrides };
}

/** Pad a series with flat bars at `price` until it is `total` bars long. */
export function padTo(specs: BarSpec[], total: number, price: number): BarSpec[] {
  return [...specs, ...flat(price, Math.max(0, total - specs.length))];
}

/** The columnar view the indicator functions take, recovered from the candles. */
export function columns(candles: Candle[]): {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
} {
  return {
    time: candles.map((c) => c[OPEN_TIME]),
    open: candles.map((c) => c[OPEN]),
    high: candles.map((c) => c[HIGH]),
    low: candles.map((c) => c[LOW]),
    close: candles.map((c) => c[CLOSE]),
  };
}

/**
 * `Price crosses_above <level>`.
 *
 * Chosen over `above` deliberately: `above` is true on every bar the close sits over
 * the level, which fires a fresh signal the moment each trade closes. `crosses_above`
 * reads two bars and fires once, which is the whole point of these fixtures.
 */
export function crossUp(level: number = TRIGGER, join: StrategyCondition["join"] = "IF") {
  return {
    id: `cond-cross-${level}`,
    category: "price",
    subject: "Price",
    operator: "crosses_above",
    value: String(level),
    join,
  } satisfies StrategyCondition;
}

/**
 * A rule the engine cannot measure, for the diagnostics tests.
 *
 * "Order block" is neither a candle shape nor an operand `resolveOperand` knows, and
 * `is_true` has no numeric right-hand side, so this is skipped rather than compiled —
 * which is the behaviour under test, not a mistake in the fixture.
 */
export function untestable(join: StrategyCondition["join"] = "AND") {
  return {
    id: "cond-order-block",
    category: "liquidity",
    subject: "Order block",
    operator: "is_true",
    value: "true",
    join,
  } satisfies StrategyCondition;
}

/**
 * Risk rules whose text parses to a 2x ATR(14) stop and a 2R target.
 *
 * Both strings matter more than they look. `exits.ts` falls back to 1.5x ATR(14) and 2R
 * for anything it cannot read, silently apart from a note — so a fixture with a typo in
 * the stop text still produces trades, still passes a loose assertion, and tests
 * something other than what it claims. These two are the strings the parser recognises.
 */
export function riskRules(overrides: Partial<RiskRules> = {}): RiskRules {
  return {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "2 x ATR(14)",
    takeProfit: "2R",
    positionSizing: "Fixed fractional risk",
    ...overrides,
  };
}

/** The ATR multiple `riskRules()` above resolves to. */
export const STOP_ATR_MULTIPLE = 2;
/** The R target `riskRules()` above resolves to. */
export const TARGET_R = 2;

/**
 * A long-only strategy.
 *
 * The direction comes from the entry action's wording, which is what
 * `declaredDirection` reads first. Leaving it out would make the engine infer the
 * direction from the operators' bias and add a note about having guessed — testable,
 * but not what these fixtures are for.
 */
export function longStrategy(
  entryConditions: StrategyCondition[],
  risk: Partial<RiskRules> = {},
  exitConditions: StrategyCondition[] = [],
): StrategyRules {
  return {
    name: "Level reclaim",
    description: "A deterministic fixture strategy.",
    sessions: [],
    entryConditions,
    exitConditions,
    actions: [
      { id: "act-entry", kind: "entry", label: "Enter long", detail: "Buy the next bar open" },
    ],
    risk: riskRules(risk),
  };
}

/**
 * Zero spread, zero slippage, zero commission, and ten decimal places.
 *
 * The precision override is the load-bearing one. The engine rounds every recorded
 * entry and exit to `spec.precision`, which is 2 for gold — and a stop distance of
 * 3.5714285714 rounded to 1997.43 cannot be compared against an ATR to eight decimal
 * places. Ten places puts the rounding four orders of magnitude below the tolerance.
 */
export const NO_COSTS: Partial<InstrumentSpec> = {
  spread: 0,
  slippage: 0,
  commissionRate: 0,
  precision: 10,
};

export const INITIAL_CAPITAL = 100_000;

export function runInput(
  strategy: StrategyRules,
  candles: Candle[],
  overrides: Partial<BacktestRunInput> = {},
): BacktestRunInput {
  const last = candles[candles.length - 1];
  return {
    strategy,
    candles,
    instrument: "XAUUSD",
    initialCapital: INITIAL_CAPITAL,
    riskPerTradePct: 1,
    periodStart: new Date(candles[0]?.[OPEN_TIME] ?? START_MS).toISOString(),
    periodEnd: new Date(last?.[OPEN_TIME] ?? START_MS).toISOString(),
    costs: NO_COSTS,
    ...overrides,
  };
}

/** `bt-<entryIndex>-<exitIndex>`, the id format `closePosition` writes. */
export function barIndicesFromId(id: string): { entryIndex: number; exitIndex: number } {
  const match = /^bt-(\d+)-(\d+)$/.exec(id);
  if (!match) throw new Error(`Trade id "${id}" is not in the bt-<entry>-<exit> form`);
  return { entryIndex: Number(match[1]), exitIndex: Number(match[2]) };
}
