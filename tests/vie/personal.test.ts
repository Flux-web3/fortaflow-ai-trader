/**
 * The personal profile end to end: a Binance Vision CSV → P1 entitlement → mapping →
 * bridge → the unchanged runBacktest. The CSV here is synthetic but in Vision's exact spot
 * layout (µs timestamps, 12 columns); it is not a Binance dataset file.
 */
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import { EntitlementDenied } from "../../src/lib/vie/entitlements";
import { runPersonalVisionBacktest } from "../../src/lib/vie/personal";
import { crossUp, longStrategy } from "../backtest/fixtures";
import { binanceSpot } from "./fixtures";

const OWNER = "owner-user-id";
const HOUR = 3_600_000;
const START = Date.UTC(2025, 0, 1);

/** Vision spot layout from 2025: microsecond open/close times. */
function visionCsv(count: number): string {
  return syntheticCandles({
    instrument: binanceSpot,
    startMs: START,
    intervalMs: HOUR,
    count,
    seed: 11,
    startPrice: 100,
  })
    .map((c) =>
      [
        c.openTimeMs * 1000,
        c.open,
        c.high,
        c.low,
        c.close,
        c.baseVolume,
        (c.openTimeMs + HOUR) * 1000 - 1,
        c.quoteVolume,
        10,
        "1",
        "100",
        "0",
      ].join(","),
    )
    .join("\n");
}

const run = (over: Partial<Parameters<typeof runPersonalVisionBacktest>[0]> = {}) =>
  runPersonalVisionBacktest({
    ownerUserId: OWNER,
    userId: OWNER,
    csvText: visionCsv(300),
    symbol: "BTCUSDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    interval: "1h",
    strategy: longStrategy([crossUp(100)]),
    initialCapital: 10_000,
    riskPerTradePct: 1,
    now: new Date("2026-11-23T00:00:00Z"),
    ...over,
  });

describe("personal Binance Vision backtest (P1)", () => {
  test("the owner's file runs end to end and carries the required attribution", () => {
    const out = run();
    expect(out.rejectedRows).toBe(0);
    expect(out.bridge.candles).toHaveLength(300);
    expect(out.bridge.candles[0]?.[0]).toBe(START);
    expect(out.bridge.decisions[0]?.entitlementId).toBe("P1-binance-vision-personal");
    expect(out.bridge.attribution).toEqual([
      "Binance Vision (data.binance.vision), CC BY-NC-SA 4.0",
    ]);
    expect(out.result.bars).toHaveLength(300);
  });
  test("anyone other than the owner is refused before the file is mapped", () => {
    expect(() => run({ userId: "someone-else" })).toThrow(EntitlementDenied);
  });
  test("an unsupported interval is refused, not guessed", () => {
    expect(() => run({ interval: "7m" })).toThrow(/Unsupported interval/);
  });
});
