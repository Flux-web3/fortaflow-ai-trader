/**
 * Conformance 14 and 25: the engine bridge admits only entitled, final, usable bars, and a
 * licensed series runs end to end through the existing, unchanged `runBacktest`.
 */
import { describe, expect, test } from "bun:test";
import { runBacktest } from "../../src/lib/backtest/engine";
import { toEngineCandles } from "../../src/lib/vie/bridge";
import { EntitlementDenied } from "../../src/lib/vie/entitlements";
import type { CandleEvent } from "../../src/lib/vie/events";
import { defaultRegistry } from "../../src/lib/vie/registry";
import { mapKlineCsv } from "../../src/lib/vie/adapters/binance";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import { crossUp, longStrategy, NO_COSTS } from "../backtest/fixtures";
import { binanceSpot, ctx, README_SPOT_KLINE_US } from "./fixtures";

const OWNER = "owner-user-id";
const registry = defaultRegistry({ ownerUserId: OWNER });
const HOUR = 3_600_000;
const START = Date.UTC(2025, 0, 1);
const devReq = {
  registry,
  dataset: "candles",
  profile: "development" as const,
  environment: "local" as const,
  at: new Date("2026-11-23T00:00:00Z"),
};
const series = (seed = 7, count = 400) =>
  syntheticCandles({
    instrument: binanceSpot,
    startMs: START,
    intervalMs: HOUR,
    count,
    seed,
    startPrice: 100,
    volatility: 0.01,
  });

describe("engine bridge", () => {
  test("25: a licensed series runs end to end through runBacktest, deterministically", () => {
    const bridged = toEngineCandles(series(), devReq);
    expect(bridged.candles).toHaveLength(400);
    expect(bridged.decisions.map((d) => d.entitlementId)).toEqual(["P0-synthetic"]);
    const input = {
      strategy: longStrategy([crossUp(100)]),
      candles: bridged.candles,
      instrument: "BTCUSDT",
      initialCapital: 10_000,
      riskPerTradePct: 1,
      periodStart: new Date(START).toISOString(),
      periodEnd: new Date(START + 400 * HOUR).toISOString(),
      costs: NO_COSTS,
    };
    const a = runBacktest(input);
    const b = runBacktest(input);
    expect(a.bars).toHaveLength(400);
    expect(a.trades.length).toBeGreaterThan(0);
    expect(b.trades).toEqual(a.trades);
  });

  test("25: unlicensed data never reaches the engine", () => {
    // Real Binance Vision rows: allowed for the owner's personal profile only.
    const { events } = mapKlineCsv(README_SPOT_KLINE_US, HOUR, ctx());
    expect(() => toEngineCandles(events, { ...devReq, dataset: "klines" })).toThrow(
      EntitlementDenied,
    );
    expect(() =>
      toEngineCandles(events, {
        ...devReq,
        dataset: "klines",
        profile: "personal",
        userId: "intruder",
      }),
    ).toThrow(EntitlementDenied);
    const ok = toEngineCandles(events, {
      ...devReq,
      dataset: "klines",
      profile: "personal",
      userId: OWNER,
    });
    expect(ok.candles[0]).toEqual([START, 4.1507, 4.1587, 4.1506, 4.1554, 539.23]);
    expect(ok.attribution).toEqual(["Binance Vision (data.binance.vision), CC BY-NC-SA 4.0"]);
  });

  test("25: unfinished and flagged bars are excluded and counted, never repaired", () => {
    const bars = series(9, 60);
    const [first, second, ...rest] = bars as [CandleEvent, CandleEvent, ...CandleEvent[]];
    const mixed = [
      { ...first, quality: "invalid" as const },
      { ...second, final: false },
      ...rest,
      rest[0] as CandleEvent,
    ];
    const out = toEngineCandles(mixed, devReq);
    expect(out.excluded).toEqual({ notFinal: 1, flagged: 2 }); // invalid + the duplicate
    expect(out.candles).toHaveLength(58);
  });

  test("14: a source switch is a new provenance; a mixed series is refused unless every source is entitled", () => {
    const a = series(1, 60);
    const switched = a.map((e, i) =>
      i < 30 ? e : { ...e, provenance: { ...e.provenance, provider: "binance_rest" } },
    );
    expect(() => toEngineCandles(switched, devReq)).toThrow(EntitlementDenied);
    // The original series is untouched by the attempt.
    expect(a.every((e) => e.provenance.provider === "synthetic")).toBe(true);
  });

  test("out-of-order source events are flagged before accepted bars are sorted", () => {
    const bars = series(12, 4);
    const out = toEngineCandles(
      [bars[1] as CandleEvent, bars[0] as CandleEvent, ...bars.slice(2)],
      devReq,
    );
    expect(out.excluded.flagged).toBe(1);
    expect(out.candles.map((c) => c[0])).toEqual([
      START + HOUR,
      START + 2 * HOUR,
      START + 3 * HOUR,
    ]);
  });

  test("inverse products cannot borrow a Spot entitlement through the bridge", () => {
    const { events } = mapKlineCsv(README_SPOT_KLINE_US, HOUR, ctx());
    const inverse = events.map((e) => ({ ...e, instrumentId: "binance:inverse_perpetual:BTCUSD" }));
    expect(() =>
      toEngineCandles(inverse, {
        ...devReq,
        dataset: "klines",
        profile: "personal",
        userId: OWNER,
      }),
    ).toThrow(EntitlementDenied);
  });

  test("event provenance venue must match its canonical instrument", () => {
    const malformed = series(13, 2).map((e) => ({
      ...e,
      provenance: { ...e.provenance, venue: "okx" },
    }));
    expect(() => toEngineCandles(malformed, devReq)).toThrow(/provenance venue/);
  });

  test("volume that is not traded volume is not passed off as volume", () => {
    const fx = series(4, 60).map((e) => ({ ...e, volumeSemantics: "quoted_size" as const }));
    const out = toEngineCandles(fx, devReq);
    expect(out.volumeIsTraded).toBe(false);
    expect(out.candles.every((c) => c[5] === 0)).toBe(true);
  });

  test("one instrument at one interval", () => {
    const mixed = [...series(1, 2), { ...(series(1, 1)[0] as CandleEvent), intervalMs: 60_000 }];
    expect(() => toEngineCandles(mixed, devReq)).toThrow(/one instrument at one interval/);
  });
});
