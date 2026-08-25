/**
 * The four strategies a new account starts with.
 *
 * An empty trading app looks broken rather than new: no strategy to open, nothing to
 * backtest, every chart a flat line. So `seedService` copies these into the account at
 * the end of onboarding, where they become ordinary rows — editable, versionable,
 * deletable, and nobody else's.
 *
 * WHAT CHANGED WHEN THE ENGINE BECAME REAL
 * These replaced four fixtures that shipped with fabricated results attached: a 62.4%
 * win rate, a 1.84 profit factor, three versions of history with performance snapshots
 * for versions nobody had ever run. Numbers a trader could read, believe and act on,
 * measured against nothing. Every one of them is gone. A template arrives with zeroed
 * stats and no backtests, and the first real number in the account is one the trader
 * produced by running the engine over real bars.
 *
 * WHY EVERY RULE HERE IS TESTABLE
 * The engine skips rules it cannot measure from price data and says so, which is the
 * right behaviour for a strategy someone typed. It is the wrong first impression for
 * the strategies the app hands out itself — "3 of your rules could not be tested"
 * reads as a broken app when the app wrote the rules. So these use only what the rule
 * compiler resolves: sessions, price levels, previous-day levels, RSI, EMA, volume
 * against its own average, and the candle shapes with an agreed definition.
 *
 * That constraint cost something, and it is worth naming. The original London sweep
 * template asked for a market-structure shift and an unmitigated fair value gap; the
 * gold template asked for a Bollinger band and an RSI divergence. Those are real ways
 * people trade and none of them are derivable from one stream of OHLCV bars. They are
 * not in these templates. The strategies below are simpler than the names suggest,
 * and the descriptions say what they actually do rather than what the name implies.
 */

// Relative rather than the `@/lib/types` alias the rest of the seeder layer uses, because
// this module is now reachable from `tests/`. `tsconfig.tests.json` declares no `paths`
// deliberately — Bun resolves aliases from the root config rather than the one tsc was
// pointed at — so an aliased import here typechecks nowhere and the templates would be the
// one shipped artefact no test could assert against.
import type { Strategy } from "../types";

/**
 * A starter strategy, minus everything that belongs to the account rather than the
 * template.
 *
 * No `createdAt`, `updatedAt` or `version`: the seeder stamps those at seed time. A
 * hardcoded "created November 2024" would be a small lie on the first screen a new
 * user sees — they created this account today, and their library should say so.
 *
 * No `stats`: zeroes, written by the seeder, replaced by the first real backtest.
 */
export interface StrategyTemplate extends Omit<
  Strategy,
  "id" | "versions" | "backtestIds" | "alertIds" | "createdAt" | "updatedAt" | "version" | "stats"
> {
  /** What the initial entry in the strategy's version history says. */
  changeSummary: string;
}

export const starterStrategies: StrategyTemplate[] = [
  {
    name: "London Liquidity Sweep",
    description:
      "Fade the London open liquidity grab. When price runs the previous day's high and closes back below it inside the London morning, sell the failed break with a volatility-based stop and a 2R target, flat by the end of the day.",
    market: "Forex",
    instruments: ["EUR/USD"],
    timeframe: "M15",
    sessions: ["London"],
    status: "active",
    tags: ["liquidity", "session", "mean reversion"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "EUR/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "session",
        subject: "Session",
        operator: "within",
        value: "London (07:00–16:00 UTC)",
        join: "AND",
      },
      {
        id: "c3",
        category: "liquidity",
        subject: "Price",
        operator: "sweeps",
        value: "Previous day high",
        join: "AND",
        note: "The wick trades through the level and the candle closes back below it.",
      },
      {
        id: "c4",
        category: "structure",
        subject: "Candle",
        operator: "equals",
        value: "Bearish candle",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "price",
        subject: "Price",
        operator: "crosses_above",
        value: "Previous day high",
        join: "IF",
        note: "A close back above the swept level means the sweep failed.",
      },
    ],
    actions: [
      {
        id: "a1",
        kind: "entry",
        label: "Enter short",
        detail: "Market on the close of the rejection candle",
      },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "1.5x ATR(14) above entry" },
      { id: "a3", kind: "target", label: "Take profit", detail: "2R, closed out by end of day" },
    ],
    risk: {
      riskPerTradePct: 0.75,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 2,
      stopLoss: "1.5x ATR(14) above entry",
      takeProfit: "2R, intraday only",
      positionSizing: "Fixed fractional 0.75% of equity",
    },
    changeSummary: "Starter template — previous-day-high sweep, faded inside London.",
  },
  {
    name: "New York Breakout",
    description:
      "Momentum continuation on the New York open. Buy a break of the 20-bar high while RSI confirms strength and volume is above its own 20-period average, then trail the stop by 2x ATR toward a 3R target.",
    market: "Indices",
    instruments: ["US100"],
    timeframe: "M5",
    sessions: ["New York"],
    status: "active",
    tags: ["momentum", "breakout", "volume"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "US100",
        join: "IF",
      },
      {
        id: "c2",
        category: "session",
        subject: "Session",
        operator: "within",
        value: "New York (12:00–21:00 UTC)",
        join: "AND",
      },
      {
        id: "c3",
        category: "price",
        subject: "Price",
        operator: "breaks",
        value: "20-bar high",
        join: "AND",
      },
      {
        id: "c4",
        category: "indicator",
        subject: "RSI(14)",
        operator: "above",
        value: "55",
        join: "AND",
      },
      {
        id: "c5",
        category: "volume",
        subject: "Volume",
        operator: "above",
        value: "Average volume",
        join: "AND",
        note: "Compared against the 20-period average of volume itself.",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "indicator",
        subject: "Price",
        operator: "crosses_below",
        value: "EMA(21)",
        join: "IF",
      },
    ],
    actions: [
      {
        id: "a1",
        kind: "entry",
        label: "Enter long",
        detail: "Market on the breakout candle close",
      },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "1.5x ATR(14) below entry" },
      {
        id: "a3",
        kind: "target",
        label: "Take profit",
        detail: "3R, trailing 2x ATR(14) once in profit",
      },
    ],
    risk: {
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 3,
      stopLoss: "1.5x ATR(14) below entry",
      takeProfit: "3R, trailing 2x ATR(14)",
      positionSizing: "Fixed fractional 1% of equity",
    },
    changeSummary: "Starter template — 20-bar breakout with RSI and volume confirmation.",
  },
  {
    name: "Gold Session Reversal",
    description:
      "Mean reversion on gold in the Asia session. Sell into an overbought RSI, stop at 1.5x ATR, and take profit either at 1.5R or when RSI returns to the midline — whichever comes first.",
    market: "Metals",
    instruments: ["XAU/USD"],
    timeframe: "M30",
    sessions: ["Asia"],
    status: "testing",
    tags: ["mean reversion", "volatility", "session"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "XAU/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "session",
        subject: "Session",
        operator: "within",
        value: "Asia (00:00–09:00 UTC)",
        join: "AND",
      },
      {
        id: "c3",
        category: "indicator",
        subject: "RSI(14)",
        operator: "above",
        value: "70",
        join: "AND",
      },
      {
        id: "c4",
        category: "structure",
        subject: "Candle",
        operator: "equals",
        value: "Shooting star",
        join: "AND",
        note: "Upper wick at least twice the body — sellers took the highs back.",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "indicator",
        subject: "RSI(14)",
        operator: "below",
        value: "50",
        join: "IF",
        note: "Momentum has mean-reverted; the reason for the trade is gone.",
      },
    ],
    actions: [
      {
        id: "a1",
        kind: "entry",
        label: "Enter short",
        detail: "Market on the rejection candle close",
      },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "1.5x ATR(14) above entry" },
      { id: "a3", kind: "target", label: "Take profit", detail: "1.5R or RSI back below 50" },
    ],
    risk: {
      riskPerTradePct: 0.5,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 1.5,
      stopLoss: "1.5x ATR(14) above entry",
      takeProfit: "1.5R",
      positionSizing: "Volatility adjusted — 0.5% of equity per ATR of risk",
    },
    changeSummary: "Starter template — overbought RSI faded in the Asia session.",
  },
  {
    name: "BTC Previous-Day-High Momentum",
    description:
      "Crypto continuation. Buy BTC on an hourly close through the previous day's high with RSI above 55 and volume above its 20-period average, risking 1% for a 3R target.",
    market: "Crypto",
    instruments: ["BTC/USD"],
    timeframe: "H1",
    sessions: [],
    status: "draft",
    tags: ["crypto", "breakout", "momentum"],
    entryConditions: [
      {
        id: "c1",
        category: "instrument",
        subject: "Instrument",
        operator: "equals",
        value: "BTC/USD",
        join: "IF",
      },
      {
        id: "c2",
        category: "price",
        subject: "Price",
        operator: "breaks",
        value: "Previous day high",
        join: "AND",
      },
      {
        id: "c3",
        category: "indicator",
        subject: "RSI(14)",
        operator: "above",
        value: "55",
        join: "AND",
      },
      {
        id: "c4",
        category: "volume",
        subject: "Volume",
        operator: "above",
        value: "Average volume",
        join: "AND",
      },
    ],
    exitConditions: [
      {
        id: "x1",
        category: "indicator",
        subject: "Price",
        operator: "crosses_below",
        value: "EMA(21)",
        join: "IF",
      },
    ],
    actions: [
      { id: "a1", kind: "entry", label: "Enter long", detail: "Market on the H1 close above PDH" },
      { id: "a2", kind: "stop", label: "Stop loss", detail: "1.5x ATR(14) below entry" },
      { id: "a3", kind: "target", label: "Take profit", detail: "3R fixed" },
    ],
    risk: {
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 3,
      stopLoss: "1.5x ATR(14) below entry",
      takeProfit: "3R",
      positionSizing: "Fixed fractional 1% of equity",
    },
    // No session filter: crypto trades through the weekend and has no session that
    // means anything. An empty list is how the engine is told "every hour counts",
    // which is different from naming all four.
    changeSummary: "Starter template — previous-day-high continuation on BTC.",
  },
];
