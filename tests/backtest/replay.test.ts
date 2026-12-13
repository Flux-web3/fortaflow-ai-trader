/** The single engine entry point: version replay, calendars and refusals (H4). */
import { describe, expect, test } from "bun:test";
import { BacktestError } from "../../src/lib/backtest/engine";
import {
  calendarForRun,
  needsTimeframes,
  replayDefinition,
  replayRules,
  rulesOfVersion,
} from "../../src/lib/backtest/replay";
import type { Candle } from "../../src/lib/marketData/types";
import { compileSpec, emptyStaged, specFromStaged } from "../../src/lib/strategy/spec";

const M5 = 5 * 60_000;
const START = Date.UTC(2025, 0, 6);

function path(moves: Record<number, number>, count = 360): Candle[] {
  const out: Candle[] = [];
  let level = 100;
  for (let i = 0; i < count; i += 1) {
    const o = level;
    level = Number((level + (moves[i] ?? 0)).toFixed(6));
    out.push([START + i * M5, o, Math.max(o, level) + 0.05, Math.min(o, level) - 0.05, level, 10]);
  }
  return out;
}

function stagedDefinition() {
  const m = emptyStaged("H1", "M5");
  m.name = "replay";
  m.instrument = "BTCUSDT";
  m.direction = "long";
  m.setup.rules.leaves.push({ kind: "pattern", pattern: "bullish candle" });
  m.setup.confirmation = { mode: "on-close" };
  m.confluence = {
    none: false,
    mode: "all",
    minCount: null,
    ordered: false,
    items: [
      {
        id: "A",
        label: "M15 higher high",
        timeframe: "M15",
        rules: { join: "all", leaves: [{ kind: "pattern", pattern: "higher high" }] },
      },
    ],
  };
  m.entry.rules.leaves.push({ kind: "pattern", pattern: "bullish candle" });
  m.invalidation = { none: false, price: "close", rule: null };
  m.expiry = { kind: "bars", timeframe: "H1", bars: 6 };
  m.risk.stop = { kind: "pips", pips: 50 };
  m.risk.target = { kind: "r", multiple: 2 };
  m.risk.riskPerTradePct = 1;
  return compileSpec(specFromStaged(m)).definition!;
}

const ramp = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [60 + k, 0.1]));
const base = {
  instrument: "BTCUSDT",
  initialCapital: 10_000,
  riskPerTradePct: 1,
  periodStart: new Date(START).toISOString(),
  periodEnd: new Date(START + 360 * M5).toISOString(),
  costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
};

describe("replay", () => {
  test("a saved staged version replays as stages, with the calendar derived from the data", () => {
    const def = stagedDefinition();
    expect(rulesOfVersion(def).workflow).toBeDefined();
    const r = replayDefinition(def, {
      ...base,
      candles: path({ ...ramp, 84: 0.1, 96: 0.1 }),
      executionMs: M5,
      productType: "spot",
    });
    expect(r.diagnostics.workflow?.events.filter((e) => e.setup === 1).map((e) => e.type)).toEqual([
      "setup-detected",
      "setup-confirmed",
      "confluence-met",
      "confluence-confirmed",
      "entry-triggered",
      "consumed",
      "entry-filled",
    ]);
    expect(r.diagnostics.timeframes?.every((t) => t.calendar === "crypto-utc")).toBe(true);
  });

  test("a staged version run on bars of another timeframe is refused, never resampled", () => {
    expect(() =>
      replayDefinition(stagedDefinition(), {
        ...base,
        candles: path({}),
        executionMs: 60_000,
        productType: "spot",
      }),
    ).toThrow(/executes on 5 minutes bars, but the run has 1 minute bars/);
  });

  test("an instrument without a modelled calendar is refused for multi-timeframe rules", () => {
    expect(() =>
      replayDefinition(stagedDefinition(), {
        ...base,
        instrument: "SPX500",
        candles: path({}),
        executionMs: M5,
      }),
    ).toThrow(BacktestError);
    expect(calendarForRun("EURUSD")).toBe("fx-newyork");
    expect(calendarForRun("BTCUSDT")).toBe("crypto-utc");
    expect(calendarForRun("XAUUSD")).toBeNull();
    expect(calendarForRun("anything", "fx_spot")).toBe("fx-newyork");
  });

  test("single-timeframe rules run exactly as before, with no calendar involved", () => {
    const def = stagedDefinition();
    const flat = { ...rulesOfVersion(def), workflow: undefined };
    delete (flat as { workflow?: unknown }).workflow;
    expect(needsTimeframes(flat)).toBe(false);
    const r = replayRules({
      ...base,
      rules: flat,
      candles: path({ ...ramp, 96: 0.1 }),
      executionMs: M5,
      instrument: "SPX500",
    });
    expect(r.diagnostics.timeframes).toBeUndefined();
    expect(r.diagnostics.workflow).toBeUndefined();
  });
});
