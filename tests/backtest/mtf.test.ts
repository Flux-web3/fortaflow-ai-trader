/**
 * Multi-timeframe correctness in the existing engine (1.3.0): calendars, aggregation,
 * as-of alignment and — the critical property — no lookahead. Synthetic fixtures with
 * outcomes known by construction.
 */
import { describe, expect, test } from "bun:test";
import { periodStart } from "../../src/lib/backtest/calendar";
import { runBacktest } from "../../src/lib/backtest/engine";
import { aggregate, alignAsOf } from "../../src/lib/backtest/mtf";
import type { Candle } from "../../src/lib/marketData/types";
import {
  compileSpec,
  emptySpec,
  EXECUTION_CONTEXT_ID,
  type StrategySpec,
} from "../../src/lib/strategy/spec";

const H = 3_600_000;
const D = 24 * H;

/** Hourly crypto bars: `price(i)` gives each bar's close; small range so stops are sane. */
function hourly(
  startMs: number,
  hours: number,
  price: (i: number) => number,
  skip: Set<number> = new Set(),
): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < hours; i += 1) {
    if (skip.has(i)) continue;
    const c = price(i);
    const o = i === 0 ? c : price(i - 1);
    out.push([startMs + i * H, o, Math.max(o, c) + 0.3, Math.min(o, c) - 0.3, c, 10]);
  }
  return out;
}

describe("calendars", () => {
  test("crypto D1 is UTC midnight, W1 is Monday 00:00 UTC", () => {
    const t = Date.UTC(2026, 0, 7, 15, 30); // Wed
    expect(periodStart(t, "D1", "crypto-utc")).toBe(Date.UTC(2026, 0, 7));
    expect(periodStart(t, "W1", "crypto-utc")).toBe(Date.UTC(2026, 0, 5));
    expect(periodStart(t, "H4", "crypto-utc")).toBe(Date.UTC(2026, 0, 7, 12));
  });
  test("FX D1 rolls at 17:00 New York in winter (22:00 UTC) and summer (21:00 UTC)", () => {
    expect(periodStart(Date.UTC(2026, 0, 7, 23), "D1", "fx-newyork")).toBe(
      Date.UTC(2026, 0, 7, 22),
    );
    expect(periodStart(Date.UTC(2026, 0, 7, 21), "D1", "fx-newyork")).toBe(
      Date.UTC(2026, 0, 6, 22),
    );
    expect(periodStart(Date.UTC(2026, 6, 8, 22, 30), "D1", "fx-newyork")).toBe(
      Date.UTC(2026, 6, 8, 21),
    );
  });
  test("FX H4 bars start on the New York roll; FX W1 starts Sunday 17:00 New York", () => {
    expect(periodStart(Date.UTC(2026, 0, 8, 3), "H4", "fx-newyork")).toBe(Date.UTC(2026, 0, 8, 2));
    expect(periodStart(Date.UTC(2026, 0, 8, 3), "W1", "fx-newyork")).toBe(Date.UTC(2026, 0, 4, 22));
  });
  test("FX across the March 2026 DST change: the roll moves from 22:00 to 21:00 UTC", () => {
    // US DST starts Sun 8 Mar 2026. Friday 6 Mar's day ends at 22:00 UTC (EST);
    // the next trading day opens Sun 8 Mar 17:00 EDT = 21:00 UTC.
    expect(periodStart(Date.UTC(2026, 2, 6, 21), "D1", "fx-newyork")).toBe(
      Date.UTC(2026, 2, 5, 22),
    );
    expect(periodStart(Date.UTC(2026, 2, 8, 21, 30), "D1", "fx-newyork")).toBe(
      Date.UTC(2026, 2, 8, 21),
    );
  });
});

describe("aggregation never fabricates", () => {
  test("D1 from H1: exact OHLC, complete only when every hour exists and the day has closed", () => {
    const bars = hourly(Date.UTC(2025, 0, 1), 60, (i) => 100 + i);
    const d1 = aggregate(bars, H, "D1", "crypto-utc");
    expect(d1.length).toBe(3);
    expect(d1[0]).toMatchObject({
      time: Date.UTC(2025, 0, 1),
      open: 100,
      close: 123,
      count: 24,
      expected: 24,
      complete: true,
    });
    expect(d1[0]!.high).toBeCloseTo(123.3);
    expect(d1[2]).toMatchObject({ count: 12, complete: false }); // still forming at data end
    const gappy = aggregate(
      hourly(Date.UTC(2025, 0, 1), 48, (i) => 100 + i, new Set([5])),
      H,
      "D1",
      "crypto-utc",
    );
    expect(gappy[0]).toMatchObject({ count: 23, expected: 24, complete: false });
    expect(gappy[1]!.complete).toBe(true);
  });
  test("FX weekend closure is expected, not missing", () => {
    // Thu 8 Jan 2026 22:00 UTC → Mon 12 Jan 2026 22:00 UTC, hourly, closure removed.
    const start = Date.UTC(2026, 0, 8, 22);
    const closed = (t: number) => t >= Date.UTC(2026, 0, 9, 22) && t < Date.UTC(2026, 0, 11, 22);
    const bars = hourly(start, 96, (i) => 1.1 + i * 0.0001).filter((b) => !closed(b[0]));
    const d1 = aggregate(bars, H, "D1", "fx-newyork");
    expect(
      d1.map((b) => [new Date(b.time).toISOString(), b.count, b.expected, b.complete]),
    ).toEqual([
      ["2026-01-08T22:00:00.000Z", 24, 24, true], // Friday's trading day
      ["2026-01-11T22:00:00.000Z", 24, 24, true], // Monday's, opened Sunday 17:00 NY
    ]);
  });
  test("out-of-order execution bars are refused, not reordered", () => {
    const bars = hourly(Date.UTC(2025, 0, 1), 30, (i) => 100 + i);
    [bars[3], bars[4]] = [bars[4]!, bars[3]!];
    expect(() => aggregate(bars, H, "D1", "crypto-utc")).toThrow(/strictly increasing/);
  });
});

describe("as-of alignment", () => {
  test("a daily bar becomes visible only at the close of its last hour", () => {
    const bars = hourly(Date.UTC(2025, 0, 1), 72, (i) => 100 + i);
    const d1 = aggregate(bars, H, "D1", "crypto-utc");
    const asOf = alignAsOf(bars, H, d1, 0);
    expect(asOf[0]).toBe(-1); // nothing closed yet during day 0
    expect(asOf[22]).toBe(-1);
    expect(asOf[23]).toBe(0); // the 23:00 bar closes at midnight = day 0's close
    expect(asOf[24]).toBe(0);
    expect(asOf[47]).toBe(1);
    expect(alignAsOf(bars, H, d1, 1)[47]).toBe(0);
  });
});

function mtfSpec(offset = 0): StrategySpec {
  const s = emptySpec("visual", "H1");
  s.name = "D1 trend, H1 execution";
  s.instruments = ["BTCUSDT"];
  s.direction = "long";
  s.contexts.push({
    id: "d",
    timeframe: "D1",
    role: "confirmation",
    policy: { mode: "confirmed", offset },
    source: "aggregate-from-execution",
  });
  s.entry = {
    kind: "rule",
    id: "r",
    selection: {
      indicatorId: "price",
      params: {},
      operator: "above",
      valueId: "sma",
      valueParams: { period: 9 },
    },
    context: "d",
  };
  s.risk.stop = { kind: "pips", pips: 50 };
  s.risk.target = { kind: "r", multiple: 2 };
  s.risk.riskPerTradePct = 1;
  return s;
}

/** 20 flat days around 100, then day 20 rises hour by hour to 112 at its close, then flat. */
function leakFixture(skipDay20Hour?: number): Candle[] {
  const day20 = 20 * 24;
  return hourly(
    Date.UTC(2025, 0, 1),
    26 * 24,
    (i) =>
      i < day20
        ? 100 + ((i % 2) - 0.5) * 0.2
        : i < day20 + 24
          ? 100 + ((i - day20 + 1) / 24) * 12
          : 112,
    skipDay20Hour === undefined ? new Set() : new Set([day20 + skipDay20Hour]),
  );
}

function run(spec: StrategySpec, candles: Candle[], withTimeframes = true) {
  const def = compileSpec(spec).definition!;
  return runBacktest({
    strategy: def,
    candles,
    instrument: "BTCUSDT",
    initialCapital: 10_000,
    riskPerTradePct: 1,
    periodStart: new Date(candles[0]![0]).toISOString(),
    periodEnd: new Date(candles[candles.length - 1]![0] + H).toISOString(),
    costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
    ...(withTimeframes ? { timeframes: { executionMs: H, calendar: "crypto-utc" as const } } : {}),
  });
}

describe("no lookahead in the engine", () => {
  const day21 = Date.UTC(2025, 0, 22); // midnight after day index 20
  test("a completed-daily rule fills no earlier than the first bar after that day closes", () => {
    const result = run(mtfSpec(), leakFixture());
    expect(result.trades.length).toBeGreaterThan(0);
    const first = Date.parse(result.trades[0]!.entryTime!);
    // A developing-bar reading would have fired mid-day 20 (its running close passes the
    // SMA within hours). Confirmed-only fires at day 20's close: fill at 00:00 day 21.
    expect(first).toBeGreaterThanOrEqual(day21);
    expect(first).toBe(day21);
    expect(result.diagnostics.engineVersion).toBe("1.4.0");
    expect(result.diagnostics.timeframes?.[0]).toMatchObject({
      timeframe: "D1",
      bars: 26,
      completeBars: 26,
      incompleteBars: 0,
      offsets: [0],
    });
  });
  test("offset 1 waits one further completed day", () => {
    const result = run(mtfSpec(1), leakFixture());
    expect(Date.parse(result.trades[0]!.entryTime!)).toBeGreaterThanOrEqual(day21 + D);
  });
  test("an incomplete higher-timeframe bar (missing hour) is never read", () => {
    const result = run(mtfSpec(), leakFixture(5));
    // Day 20 is incomplete, so the first visible "above" day is day 21 (flat at 112).
    expect(Date.parse(result.trades[0]!.entryTime!)).toBeGreaterThanOrEqual(day21 + D);
    expect(result.diagnostics.timeframes?.[0]?.incompleteBars).toBe(1); // day 20 only
  });
  test("without timeframe information the rule is reported as not applied, never assumed", () => {
    // Alone, it leaves nothing measurable: the engine refuses to run rather than trade on it.
    expect(() => run(mtfSpec(), leakFixture(), false)).toThrow(
      /None of this strategy's 1 entry rules can be measured/,
    );
    // Beside an execution-timeframe rule, the run proceeds and names the rule it skipped.
    const s = mtfSpec();
    s.entry = {
      kind: "any",
      id: "g",
      children: [
        s.entry!,
        {
          kind: "rule",
          id: "x",
          selection: {
            indicatorId: "ema",
            params: { period: 9 },
            operator: "crosses_above",
            valueId: "ema",
            valueParams: { period: 21 },
          },
          context: EXECUTION_CONTEXT_ID,
        },
      ],
    };
    const result = run(s, leakFixture(), false);
    expect(result.diagnostics.skippedConditions.map((c) => c.reason).join(" ")).toMatch(
      /D1 bars were not available/,
    );
  });
  test("replay is deterministic", () => {
    expect(JSON.stringify(run(mtfSpec(), leakFixture()).trades)).toBe(
      JSON.stringify(run(mtfSpec(), leakFixture()).trades),
    );
  });
  test("two higher timeframes in one strategy (H4 and D1) both apply", () => {
    const s = mtfSpec();
    s.contexts.push({
      id: "h4",
      timeframe: "H4",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
    s.entry = {
      kind: "all",
      id: "g",
      children: [
        s.entry!,
        {
          kind: "rule",
          id: "r2",
          selection: {
            indicatorId: "price",
            params: {},
            operator: "above",
            valueId: "ema",
            valueParams: { period: 9 },
          },
          context: "h4",
        },
      ],
    };
    const result = run(s, leakFixture());
    expect(result.diagnostics.timeframes?.map((t) => t.timeframe).sort()).toEqual(["D1", "H4"]);
    expect(Date.parse(result.trades[0]!.entryTime!)).toBeGreaterThanOrEqual(day21);
  });
  test("single-timeframe definitions are unaffected (no timeframes in diagnostics)", () => {
    const s = mtfSpec();
    s.contexts = s.contexts.slice(0, 1);
    s.entry = {
      ...(s.entry as Extract<typeof s.entry, { kind: "rule" }>),
      context: EXECUTION_CONTEXT_ID,
    };
    expect(run(s, leakFixture()).diagnostics.timeframes).toBeUndefined();
  });
});
