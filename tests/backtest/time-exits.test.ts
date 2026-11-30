/**
 * Time-based exits (Sprint 03, AC-SB-03): a time stop after N bars, and flat at the end of
 * the UTC day. The engine had both, parsed from free text, with no test. These pin the
 * semantics the guided builder now exposes as typed fields:
 *
 *   maxBarsInTrade = N   the position closes at the CLOSE of bar entryIndex + N.
 *   flatAtUtcDayEnd      the position closes at the CLOSE of the last bar whose UTC
 *                        calendar day differs from the next bar's (a weekend or holiday gap
 *                        counts: the last bar before it ends the day). UTC, so no DST.
 * Both are decided after the bar's stop/target test, so a stop or target touched inside the
 * bar still wins. A bar with an unreadable timestamp never reaches the engine: the
 * data-quality gate refuses the run.
 */
import { describe, expect, test } from "bun:test";
import { BacktestError, runBacktest } from "../../src/lib/backtest/engine.ts";
import { OPEN_TIME, CLOSE, type Candle } from "../../src/lib/marketData/types.ts";
import {
  BASE,
  CROSS_INDEX,
  FILL_INDEX,
  TRIGGER,
  barIndicesFromId,
  crossBar,
  crossUp,
  flat,
  longStrategy,
  padTo,
  runInput,
  toCandles,
} from "./fixtures.ts";
import type { RiskRules } from "../../src/lib/types/index.ts";

const DAY_MS = 86_400_000;
const TOTAL = 80;
// Bars after the cross sit flat a little above the trigger: inside the stop and short of
// the 2R target, so only a time rule (or the end of the data) can close the trade.
const HOLD = TRIGGER + 1;

function series(): Candle[] {
  return toCandles(padTo([...flat(BASE, CROSS_INDEX), crossBar()], TOTAL, HOLD));
}

function firstTrade(risk: Partial<RiskRules>, candles = series()) {
  const result = runBacktest(runInput(longStrategy([crossUp()], risk), candles));
  const trade = result.trades[0];
  if (!trade) throw new Error("expected a trade");
  return { trade, result, ...barIndicesFromId(trade.id) };
}

describe("time stop (maxBarsInTrade)", () => {
  test("closes at the close of the Nth bar after the entry bar", () => {
    const candles = series();
    const { entryIndex, exitIndex, trade } = firstTrade({ maxBarsInTrade: 5 }, candles);
    expect(entryIndex).toBe(FILL_INDEX);
    expect(exitIndex).toBe(FILL_INDEX + 5);
    expect(trade.exit).toBeCloseTo(candles[FILL_INDEX + 5]![CLOSE], 8);
  });

  test("the older text form still means the same thing", () => {
    const { exitIndex } = firstTrade({ takeProfit: "2R, exit after 5 bars" });
    expect(exitIndex).toBe(FILL_INDEX + 5);
  });

  test("the typed value wins over a different text value", () => {
    const { exitIndex } = firstTrade({ maxBarsInTrade: 3, takeProfit: "2R, exit after 9 bars" });
    expect(exitIndex).toBe(FILL_INDEX + 3);
  });

  test("an invalid typed value is not applied and is reported, never rounded", () => {
    for (const bad of [0, -2, 2.5]) {
      const { exitIndex, result } = firstTrade({ maxBarsInTrade: bad });
      expect(exitIndex).toBe(TOTAL - 1); // end of data
      expect(result.diagnostics.notes.some((n) => n.includes("not a positive whole number"))).toBe(
        true,
      );
    }
  });
});

describe("flat at the end of the UTC day (flatAtUtcDayEnd)", () => {
  test("closes at the last bar of the entry's UTC day", () => {
    const candles = series();
    const { exitIndex } = firstTrade({ flatAtUtcDayEnd: true }, candles);
    const entryDay = Math.floor(candles[FILL_INDEX]![OPEN_TIME] / DAY_MS);
    expect(Math.floor(candles[exitIndex]![OPEN_TIME] / DAY_MS)).toBe(entryDay);
    expect(Math.floor(candles[exitIndex + 1]![OPEN_TIME] / DAY_MS)).toBe(entryDay + 1);
    expect(new Date(candles[exitIndex]![OPEN_TIME]).getUTCHours()).toBe(23);
  });

  test("a gap in the data (weekend, holiday) ends the day at the last bar before it", () => {
    const candles = series().map((c, i): Candle => {
      const shifted = i > FILL_INDEX + 1 ? c[OPEN_TIME] + 2 * DAY_MS : c[OPEN_TIME];
      return [shifted, c[1], c[2], c[3], c[4], c[5]];
    });
    const { exitIndex } = firstTrade({ flatAtUtcDayEnd: true }, candles);
    expect(exitIndex).toBe(FILL_INDEX + 1);
  });

  test("the earlier of the two time rules closes the trade", () => {
    // Entry at 17:00 UTC (bar 41 of an hourly series from midnight): day end is bar 47.
    expect(firstTrade({ flatAtUtcDayEnd: true, maxBarsInTrade: 3 }).exitIndex).toBe(FILL_INDEX + 3);
    expect(firstTrade({ flatAtUtcDayEnd: true, maxBarsInTrade: 20 }).exitIndex).toBe(47);
  });

  test("the older text form still means the same thing", () => {
    expect(firstTrade({ takeProfit: "2R, no overnight" }).exitIndex).toBe(47);
  });
});

describe("precedence and absence", () => {
  test("a stop touched inside the bar wins over a time rule due on the same bar", () => {
    const candles = series();
    const i = FILL_INDEX + 3;
    const bar = candles[i]!;
    candles[i] = [bar[0], bar[1], bar[2], BASE - 50, bar[4], bar[5]];
    const { exitIndex, trade } = firstTrade({ maxBarsInTrade: 3 }, candles);
    expect(exitIndex).toBe(i);
    expect(trade.exit).toBeLessThan(candles[i]![CLOSE]);
  });

  test("a definition without the fields (every version saved before them) is unchanged", () => {
    expect(firstTrade({}).exitIndex).toBe(TOTAL - 1);
  });

  test("an unreadable timestamp refuses the run before any time rule could misfire", () => {
    const candles = series();
    const bar = candles[FILL_INDEX + 2]!;
    candles[FILL_INDEX + 2] = [Number.NaN, bar[1], bar[2], bar[3], bar[4], bar[5]];
    expect(() =>
      runBacktest(runInput(longStrategy([crossUp()], { flatAtUtcDayEnd: true }), candles)),
    ).toThrow(BacktestError);
  });
});
