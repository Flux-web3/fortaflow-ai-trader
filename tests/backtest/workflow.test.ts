/**
 * Staged top-down workflow acceptance fixtures (AC-002.22/23, AC-006.8/9/10/11).
 *
 * Every fixture is a synthetic M5 price path whose outcome is known by construction. The
 * price is a "level" that only moves where a fixture says so; bar i opens at the previous
 * level and closes at its own, with a fixed 0.05 wick either side. So:
 *   - an H1 bar is a "bullish candle" exactly when the level rose during that hour;
 *   - an M15 bar makes a "higher high" when the level rose during it, a "lower low" when it fell;
 *   - an M5 bar is a "bullish candle" exactly when its own level step was up.
 * Setup = H1 bullish candle. Confluence A = M15 higher high, B = M15 lower low,
 * C = M15 bullish candle. Entry trigger = M5 bullish candle.
 *
 * Fixture numbers refer to the product-owner clarification's list of 18; 12 is covered here
 * at the engine boundary and again in the spec validation tests, and 18 is in the Pine tests.
 */
import { describe, expect, test } from "bun:test";
import { BacktestError, runBacktest, type StrategyRules } from "../../src/lib/backtest/engine";
import type { Candle } from "../../src/lib/marketData/types";
import type {
  StagedWorkflowRules,
  StrategyCondition,
  WorkflowEvent,
  WorkflowEventType,
} from "../../src/lib/types";

const M5 = 5 * 60_000;
const START = Date.UTC(2025, 0, 6); // Monday 00:00 UTC

let ids = 0;
const shape = (name: string): StrategyCondition => ({
  id: `c${(ids += 1)}`,
  category: "structure",
  subject: name,
  operator: "is_true",
  value: "",
  join: "IF",
});

/** M5 bars from `start`, `count` long, with the level moved by `moves[barIndex]`. */
function path(
  moves: Record<number, number>,
  count = 360,
  start = START,
  times?: number[],
): Candle[] {
  const out: Candle[] = [];
  let level = 100;
  for (let i = 0; i < count; i += 1) {
    const o = level;
    level = Number((level + (moves[i] ?? 0)).toFixed(6));
    const c = level;
    out.push([
      times?.[i] ?? start + i * M5,
      o,
      Math.max(o, c) + 0.05,
      Math.min(o, c) - 0.05,
      c,
      10,
    ]);
  }
  return out;
}

/** Hour 5 (bars 60-71) ramps +0.1 per bar: the H1 setup bar, closing 06:00 UTC at bar 71. */
const SETUP_RAMP: Record<number, number> = Object.fromEntries(
  Array.from({ length: 12 }, (_, k) => [60 + k, 0.1]),
);
const UP_M15_AT_0700 = { 84: 0.1 }; // confluence A (and C) visible at bar 86, 07:15
const DIP_M15_AT_0730 = { 90: -0.05 }; // confluence B visible at bar 92, 07:45
const ENTRY_M5_AT_0800 = { 96: 0.1 }; // entry trigger at bar 96, fill at 97

const A = () => ({
  id: "A",
  label: "M15 higher high",
  timeframe: "M15" as const,
  conditions: [shape("higher high")],
});
const B = () => ({
  id: "B",
  label: "M15 lower low",
  timeframe: "M15" as const,
  conditions: [shape("lower low")],
});
const C = () => ({
  id: "C",
  label: "M15 bullish candle",
  timeframe: "M15" as const,
  conditions: [shape("bullish candle")],
});

function workflow(over: Partial<StagedWorkflowRules> = {}): StagedWorkflowRules {
  return {
    setup: {
      label: "H1 bullish candle",
      timeframe: "H1",
      direction: "long",
      conditions: [shape("bullish candle")],
      confirmation: { mode: "on-close" },
    },
    confluence: { mode: "all", minCount: null, ordered: false, items: [A()] },
    entry: { label: "M5 bullish candle", timeframe: "M5", conditions: [shape("bullish candle")] },
    invalidation: { price: { basis: "close" }, conditions: null },
    expiry: { kind: "bars", timeframe: "H1", bars: 6 },
    ...over,
  };
}

function strategy(
  wf: StagedWorkflowRules,
  risk: Partial<StrategyRules["risk"]> = {},
): StrategyRules {
  return {
    name: "top-down",
    description: "",
    sessions: [],
    entryConditions: [],
    exitConditions: [],
    actions: [],
    risk: {
      riskPerTradePct: 1,
      maxConcurrentPositions: 1,
      maxDailyLossPct: 0,
      stopLoss: "50 pips",
      takeProfit: "2R",
      positionSizing: "",
      ...risk,
    },
    workflow: wf,
  };
}

function run(
  wf: StagedWorkflowRules,
  candles: Candle[],
  opts: {
    executionMs?: number;
    calendar?: "crypto-utc" | "fx-newyork";
    instrument?: string;
    risk?: Partial<StrategyRules["risk"]>;
  } = {},
) {
  const executionMs = opts.executionMs ?? M5;
  return runBacktest({
    strategy: strategy(wf, opts.risk),
    candles,
    instrument: opts.instrument ?? "BTCUSDT",
    initialCapital: 10_000,
    riskPerTradePct: 1,
    periodStart: new Date(candles[0]![0]).toISOString(),
    periodEnd: new Date(candles[candles.length - 1]![0] + executionMs).toISOString(),
    costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
    timeframes: { executionMs, calendar: opts.calendar ?? "crypto-utc" },
  });
}

/** The event trace of one setup (default the first). Later price moves can legitimately
 * start further setups; each fixture asserts on the setup it is about. */
const trace = (events: WorkflowEvent[], setup = 1) =>
  events.filter((e) => e.setup === setup).map((e) => `${e.setup}:${e.type}@${e.barIndex}`);
const ofType = (events: WorkflowEvent[], type: WorkflowEventType) =>
  events.filter((e) => e.type === type);
const iso = (ms: number) => new Date(ms).toISOString();

describe("staged workflow: setup → confluence → entry", () => {
  test("1. H1 setup confirms, M15 confluence confirms, M5 entry triggers — in that order", () => {
    const r = run(workflow(), path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const wf = r.diagnostics.workflow!;
    expect(trace(wf.events)).toEqual([
      "1:setup-detected@71",
      "1:setup-confirmed@71",
      "1:confluence-met@86",
      "1:confluence-confirmed@86",
      "1:entry-triggered@96",
      "1:consumed@96",
      "1:entry-filled@97",
    ]);
    expect(wf.events[0]).toMatchObject({
      time: iso(START + 6 * 3_600_000),
      timeframe: "H1",
      sourceBar: iso(START + 5 * 3_600_000),
    });
    expect(wf.events[2]).toMatchObject({ timeframe: "M15", sourceBar: iso(START + 7 * 3_600_000) });
    // Hour 8 also rose (the trigger bar), so a second setup is detected at 09:00 and,
    // finding no confluence, expires: correct, and recorded.
    expect(trace(wf.events, 2)).toEqual([
      "2:setup-detected@107",
      "2:setup-confirmed@107",
      "2:expired@179",
    ]);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.entryIndex).toBe(97);
    expect(r.trades[0]!.direction).toBe("long");
    expect(wf).toMatchObject({
      executionTimeframe: "M5",
      setupTimeframe: "H1",
      confluenceTimeframes: ["M15"],
      entryTimeframe: "M5",
      eventsTruncated: false,
    });
    expect(wf.summary).toMatchObject({
      setupsDetected: 2,
      setupsConfirmed: 2,
      expired: 1,
      entriesTriggered: 1,
      entriesFilled: 1,
    });
    expect(r.diagnostics.engineVersion).toBe("1.5.0");
    expect(r.diagnostics.timeframes?.map((t) => t.timeframe).sort()).toEqual(["H1", "M15"]);
  });

  test("2. an H1 setup that is never confirmed is rejected, and nothing downstream runs", () => {
    const wf = workflow({
      setup: {
        ...workflow().setup,
        confirmation: { mode: "next-bars", conditions: [shape("bullish candle")], withinBars: 1 },
      },
    });
    const r = run(wf, path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    expect(trace(r.diagnostics.workflow!.events)).toEqual([
      "1:setup-detected@71",
      "1:setup-not-confirmed@83",
    ]);
    expect(r.trades).toHaveLength(0);
    // Same rule, and the next H1 bar does confirm it: hour 6 rises too.
    const ramp6 = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [72 + k, 0.01]));
    const ok = run(wf, path({ ...SETUP_RAMP, ...ramp6, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    expect(trace(ok.diagnostics.workflow!.events).slice(0, 2)).toEqual([
      "1:setup-detected@71",
      "1:setup-confirmed@83",
    ]);
    expect(ok.trades).toHaveLength(1);
  });

  test("3. M15 confluence that formed before the H1 setup was confirmed does not count", () => {
    // The ramp hour's own M15 bars all make higher highs, the last one closing at 06:00 —
    // the same instant the setup confirms. None may count. The first counted confluence is
    // the 08:00-08:15 M15 bar (its rise is the M5 bar at 08:00), so that M5 bar was a
    // trigger before confluence and no entry follows.
    const r = run(workflow(), path({ ...SETUP_RAMP, ...ENTRY_M5_AT_0800 }));
    const met = ofType(r.diagnostics.workflow!.events, "confluence-met").filter(
      (e) => e.setup === 1,
    );
    expect(met.map((e) => e.sourceBar)).toEqual([iso(START + 8 * 3_600_000)]);
    for (const e of met)
      expect(Date.parse(e.sourceBar)).toBeGreaterThanOrEqual(START + 6 * 3_600_000);
    expect(ofType(r.diagnostics.workflow!.events, "entry-triggered")).toHaveLength(0);
    expect(r.trades).toHaveLength(0);
  });

  test("4. a setup invalidated before confluence produces no entry", () => {
    // Bar 78 closes at 99.7, below the setup bar's low (99.95).
    const r = run(
      workflow(),
      path({ ...SETUP_RAMP, 78: -1.5, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }),
    );
    const events = r.diagnostics.workflow!.events.filter((e) => e.setup === 1);
    expect(trace(events)).toEqual([
      "1:setup-detected@71",
      "1:setup-confirmed@71",
      "1:invalidated@78",
    ]);
    expect(events[2]!.detail).toContain("below the setup low");
    expect(r.trades).toHaveLength(0);
  });

  test("5. a setup that expires before the entry trigger produces no entry", () => {
    const wf = workflow({ expiry: { kind: "bars", timeframe: "H1", bars: 2 } });
    const r = run(wf, path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const events = r.diagnostics.workflow!.events.filter((e) => e.setup === 1);
    // Confirmed at H1 index 5; two more H1 bars have closed at 08:00 (bar 95).
    expect(trace(events)).toEqual([
      "1:setup-detected@71",
      "1:setup-confirmed@71",
      "1:confluence-met@86",
      "1:confluence-confirmed@86",
      "1:expired@95",
    ]);
    expect(r.trades).toHaveLength(0);
  });

  test("6. only one of two required (ALL) confluence rules appears: no entry", () => {
    const wf = workflow({
      confluence: { mode: "all", minCount: null, ordered: false, items: [A(), B()] },
    });
    const r = run(wf, path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const events = r.diagnostics.workflow!.events;
    expect(ofType(events, "confluence-met").map((e) => e.detail)).toEqual([
      expect.stringContaining("M15 higher high"),
    ]);
    expect(ofType(events, "confluence-confirmed")).toHaveLength(0);
    expect(r.trades).toHaveLength(0);
  });

  test("7. ALL rules satisfied in the required order; the reverse order is not", () => {
    const ordered = workflow({
      confluence: { mode: "all", minCount: null, ordered: true, items: [A(), B()] },
    });
    const good = run(
      ordered,
      path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...DIP_M15_AT_0730, ...ENTRY_M5_AT_0800 }),
    );
    expect(trace(good.diagnostics.workflow!.events)).toEqual([
      "1:setup-detected@71",
      "1:setup-confirmed@71",
      "1:confluence-met@86",
      "1:confluence-met@92",
      "1:confluence-confirmed@92",
      "1:entry-triggered@96",
      "1:consumed@96",
      "1:entry-filled@97",
    ]);
    // B (dip at 07:00) then A (rise at 07:30): ordered refuses, unordered accepts.
    const reversed = path({ ...SETUP_RAMP, 84: -0.05, 90: 0.1, ...ENTRY_M5_AT_0800 });
    expect(run(ordered, reversed).trades).toHaveLength(0);
    const unordered = workflow({
      confluence: { mode: "all", minCount: null, ordered: false, items: [A(), B()] },
    });
    expect(run(unordered, reversed).trades).toHaveLength(1);
  });

  test("8. ANY: one of two confluence rules is enough", () => {
    const wf = workflow({
      confluence: { mode: "any", minCount: null, ordered: false, items: [B(), A()] },
    });
    const r = run(wf, path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    expect(ofType(r.diagnostics.workflow!.events, "confluence-confirmed")[0]!.barIndex).toBe(86);
    expect(r.trades).toHaveLength(1);
  });

  test("9. minimum count: 2 of 3 satisfied confirms; 3 of 3 does not", () => {
    const moves = { ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }; // A and C, not B
    const two = workflow({
      confluence: { mode: "min-count", minCount: 2, ordered: false, items: [A(), B(), C()] },
    });
    const r2 = run(two, path(moves));
    expect(ofType(r2.diagnostics.workflow!.events, "confluence-met")).toHaveLength(2);
    expect(r2.trades).toHaveLength(1);
    const three = workflow({
      confluence: { mode: "min-count", minCount: 3, ordered: false, items: [A(), B(), C()] },
    });
    expect(run(three, path(moves)).trades).toHaveLength(0);
    expect(() =>
      run(
        workflow({
          confluence: { mode: "min-count", minCount: 4, ordered: false, items: [A(), B(), C()] },
        }),
        path(moves),
      ),
    ).toThrow(BacktestError);
  });

  test("10. an entry trigger that appears before confluence is ignored", () => {
    // M5 bullish bar at 06:30 (bar 78), confluence B at 07:45 (bar 92), trigger again at 08:00.
    const wf = workflow({
      confluence: { mode: "all", minCount: null, ordered: false, items: [B()] },
    });
    const r = run(wf, path({ ...SETUP_RAMP, 78: 0.1, ...DIP_M15_AT_0730, ...ENTRY_M5_AT_0800 }));
    const entries = ofType(r.diagnostics.workflow!.events, "entry-triggered");
    expect(entries.map((e) => e.barIndex)).toEqual([96]);
    expect(r.trades[0]!.entryIndex).toBe(97);
  });

  test("11. repeated triggers within one setup give one entry; consumption blocks duplicates", () => {
    const moves = { ...SETUP_RAMP, ...UP_M15_AT_0700, 96: 0.1, 98: 0.1, 100: 0.1, 102: 0.1 };
    // The first trade closes after one bar, so the engine is flat again at 98/100/102.
    const r = run(workflow(), path(moves), { risk: { maxBarsInTrade: 1 } });
    expect(ofType(r.diagnostics.workflow!.events, "entry-triggered")).toHaveLength(1);
    expect(r.trades).toHaveLength(1);
    // Setup 1 was consumed by its entry; setup 2 (hour 8 rose) found no confluence after it.
    expect(trace(r.diagnostics.workflow!.events, 1)).toContain("1:consumed@96");
    expect(
      ofType(r.diagnostics.workflow!.events, "entry-triggered").every((e) => e.setup === 1),
    ).toBe(true);
  });

  test("12. same-pair identity: a stage written for another instrument blocks the run", () => {
    const other: StrategyCondition = {
      id: "inst",
      category: "instrument",
      subject: "Instrument",
      operator: "equals",
      value: "ETHUSDT",
      join: "IF",
    };
    const wf = workflow({
      setup: {
        ...workflow().setup,
        conditions: [other, { ...shape("bullish candle"), join: "AND" }],
      },
    });
    expect(() => run(wf, path(SETUP_RAMP))).toThrow(/cannot be evaluated as written.*ETHUSDT/);
    // The same instrument is accepted.
    const same = workflow({
      setup: {
        ...workflow().setup,
        conditions: [
          { ...other, value: "BTC/USDT" },
          { ...shape("bullish candle"), join: "AND" },
        ],
      },
    });
    expect(
      run(same, path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 })).trades,
    ).toHaveLength(1);
  });

  test("13. a required lower-timeframe dataset that is missing blocks the run, never fabricated", () => {
    // M15 data only; the entry is on M5.
    const m15 = path({}, 200).map(
      (c, i) => [START + i * 15 * 60_000, c[1], c[2], c[3], c[4], c[5]] as Candle,
    );
    expect(() => run(workflow(), m15, { executionMs: 15 * 60_000 })).toThrow(
      /lower than the M15 bars.*does not invent them/,
    );
  });

  test("14. too little history for the setup timeframe blocks the run", () => {
    const wf = workflow({ setup: { ...workflow().setup, timeframe: "W1" } });
    expect(() => run(wf, path(SETUP_RAMP))).toThrow(/No complete W1 bar/);
    const noTimeframes = () =>
      runBacktest({
        strategy: strategy(workflow()),
        candles: path(SETUP_RAMP),
        instrument: "BTCUSDT",
        initialCapital: 10_000,
        riskPerTradePct: 1,
        periodStart: iso(START),
        periodEnd: iso(START + 360 * M5),
      });
    expect(noTimeframes).toThrow(/needs the run's bar length/);
  });

  test("15. the H1 bar's final OHLC never reaches an earlier M5 decision", () => {
    // During the ramp hour every M5 bar is a bullish trigger and every M15 a higher high, but
    // the H1 setup does not exist until 06:00. Nothing may be dated before then.
    const r = run(workflow(), path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const setupClose = START + 6 * 3_600_000;
    for (const e of r.diagnostics.workflow!.events) {
      expect(Date.parse(e.time)).toBeGreaterThanOrEqual(setupClose);
      expect(e.barIndex).toBeGreaterThanOrEqual(71);
    }
    // The price invalidation level is the completed setup bar's low, known only at 06:00.
    expect(r.diagnostics.workflow!.events[0]!.detail).toContain("low 99.95");
  });

  test("16. FX: expiry counts trading bars across the weekend closure and the DST change", () => {
    // Fri 6 Mar 2026 (EST): bars 10:00-21:55 UTC; market closed until Sun 8 Mar 17:00 EDT
    // = 21:00 UTC (the US clock change happens during the closure). The setup is the H1
    // bar 15:00-16:00 New York (20:00-21:00 UTC); expiry is 3 H1 bars.
    const fri = Date.UTC(2026, 2, 6, 10);
    const sun = Date.UTC(2026, 2, 8, 21);
    const times = [
      ...Array.from({ length: 144 }, (_, k) => fri + k * M5),
      ...Array.from({ length: 72 }, (_, k) => sun + k * M5),
    ];
    const rampStart = 120; // 20:00 UTC Friday
    const moves = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [rampStart + k, 0.1]));
    const wf = workflow({
      confluence: { mode: "all", minCount: null, ordered: false, items: [] },
      expiry: { kind: "bars", timeframe: "H1", bars: 3 },
    });
    const r = run(wf, path(moves, times.length, fri, times), {
      calendar: "fx-newyork",
      instrument: "EURUSD",
    });
    const events = r.diagnostics.workflow!.events;
    expect(events[0]).toMatchObject({
      type: "setup-detected",
      time: iso(Date.UTC(2026, 2, 6, 21)),
    });
    // Elapsed bars: Fri 16:00-17:00 NY, then Sun 17:00-18:00 and 18:00-19:00 EDT.
    // A wall-clock 3 hours would have ended inside the closure; this ends at 23:00 UTC Sunday.
    expect(ofType(events, "expired")[0]!.time).toBe(iso(Date.UTC(2026, 2, 8, 23)));
  });

  test("17. repeated backtests reproduce identical events and trades", () => {
    const candles = path({
      ...SETUP_RAMP,
      ...UP_M15_AT_0700,
      ...DIP_M15_AT_0730,
      ...ENTRY_M5_AT_0800,
      200: -2,
      260: 0.5,
    });
    const a = run(workflow(), candles);
    const b = run(workflow(), candles);
    expect(b.diagnostics.workflow).toEqual(a.diagnostics.workflow);
    expect(b.trades).toEqual(a.trades);
  });
});

describe("staged workflow: lifecycle details", () => {
  test("a new setup while one is active is ignored and counted, not queued", () => {
    const hour7 = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [84 + k, 0.01]));
    const wf = workflow({
      confluence: { mode: "all", minCount: null, ordered: false, items: [B()] },
    });
    const r = run(wf, path({ ...SETUP_RAMP, ...hour7 }));
    expect(r.diagnostics.workflow!.summary.setupsIgnoredWhileActive).toBeGreaterThanOrEqual(1);
    expect(r.diagnostics.workflow!.summary.setupsDetected).toBe(1);
  });

  test("a stage with an untestable rule refuses the run instead of loosening the setup", () => {
    const wf = workflow({ setup: { ...workflow().setup, conditions: [shape("order block")] } });
    expect(() => run(wf, path(SETUP_RAMP))).toThrow(/setup cannot be evaluated as written/);
  });

  test("wick-basis invalidation fires on an intrabar breach that closes back above", () => {
    // Bar 78: level unchanged but a deep wick would need a custom bar; emulate by a drop
    // and recovery within one M5 using two bars is not intrabar, so construct directly.
    const candles = path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 });
    candles[78] = [candles[78]![0], 101.2, 101.25, 99.5, 101.2, 10];
    const close = run(workflow(), candles);
    expect(ofType(close.diagnostics.workflow!.events, "invalidated")).toHaveLength(0);
    const wick = run(
      workflow({ invalidation: { price: { basis: "wick" }, conditions: null } }),
      candles,
    );
    expect(ofType(wick.diagnostics.workflow!.events, "invalidated")[0]!.barIndex).toBe(78);
  });

  test("a rule-based invalidation (opposite H1 pattern) ends the setup", () => {
    const wf = workflow({
      invalidation: {
        price: null,
        conditions: { timeframe: "H1", conditions: [shape("bearish candle")] },
      },
    });
    const r = run(wf, path({ ...SETUP_RAMP, 75: -0.3, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const inv = ofType(r.diagnostics.workflow!.events, "invalidated");
    expect(inv[0]).toMatchObject({ barIndex: 83, timeframe: "H1" });
    expect(r.trades).toHaveLength(0);
  });

  test("provenance states every policy the run used", () => {
    const r = run(workflow(), path({ ...SETUP_RAMP, ...UP_M15_AT_0700, ...ENTRY_M5_AT_0800 }));
    const wf = r.diagnostics.workflow!;
    expect(wf.confirmation).toBe("Confirmed at the setup bar's close.");
    expect(wf.confluence).toBe("all 1");
    expect(wf.invalidation).toBe("price closing beyond the setup bar's low");
    expect(wf.expiry).toBe("6 H1 bars after confirmation.");
    expect(wf.stages.map((s) => s.stage)).toEqual(["setup", "confluence 1", "entry"]);
    expect(r.diagnostics.rulesTested[0]).toMatch(/^setup: bullish candle/);
  });
});
