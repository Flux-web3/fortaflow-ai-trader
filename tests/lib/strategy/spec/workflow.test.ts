/**
 * The staged top-down workflow in the canonical spec: pattern honesty (AC-002.24),
 * compilation into the engine form, clarification instead of defaults, top-down ordering,
 * same-instrument identity (AC-002.21, fixture 12), data compatibility (AC-006.10,
 * fixtures 13/14), and the legacy round trip.
 */
import { describe, expect, test } from "bun:test";
import { runBacktest } from "../../../../src/lib/backtest/engine";
import {
  compileRules,
  SeriesCache,
  SHAPE_NAMES,
  type Bars,
} from "../../../../src/lib/backtest/rules";
import type { Candle } from "../../../../src/lib/marketData/types";
import {
  canonicalJson,
  CONCEPTS,
  compileSpec,
  describeSpec,
  emptySpec,
  emptyWorkflow,
  EXECUTABLE_PATTERNS,
  findConcepts,
  findPattern,
  resolveInstrumentRef,
  specFromDefinition,
  validateSpec,
  type ConditionNode,
  type DatasetProfile,
  type StrategySpec,
} from "../../../../src/lib/strategy/spec";

const M5 = 5 * 60_000;
const START = Date.UTC(2025, 0, 6);

const pat = (id: string, pattern: string, context: string): ConditionNode => ({
  kind: "pattern",
  id,
  pattern,
  context,
});

function topDown(): StrategySpec {
  const s = emptySpec("visual", "M5");
  s.name = "EURUSD H1 → M15 → M5";
  s.instruments = ["BTCUSDT"];
  s.direction = "long";
  s.contexts.push(
    {
      id: "h1",
      timeframe: "H1",
      role: "signal",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    },
    {
      id: "m15",
      timeframe: "M15",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    },
  );
  const wf = emptyWorkflow("h1");
  wf.setup.label = "H1 bullish candle";
  wf.setup.condition = pat("s1", "bullish candle", "h1");
  wf.setup.confirmation = { mode: "on-close" };
  wf.confluence = {
    none: false,
    mode: "all",
    minCount: null,
    ordered: false,
    items: [
      {
        id: "A",
        label: "M15 higher high",
        context: "m15",
        condition: pat("c1", "higher high", "m15"),
      },
    ],
  };
  wf.entry = {
    label: "M5 bullish candle",
    context: "exec",
    condition: pat("e1", "bullish candle", "exec"),
  };
  wf.invalidation = { none: false, price: { basis: "close" }, rule: null };
  wf.expiry = { kind: "bars", context: "h1", bars: 6 };
  s.workflow = wf;
  s.risk.stop = { kind: "pips", pips: 50 };
  s.risk.target = { kind: "r", multiple: 2 };
  s.risk.riskPerTradePct = 1;
  return s;
}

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

const dataset = (over: Partial<DatasetProfile> = {}): DatasetProfile => ({
  id: "ds1",
  instrumentId: "binance:spot:BTCUSDT",
  productType: "spot",
  intervalMs: M5,
  volumeIsTraded: true,
  priceSide: "trade",
  firstOpenMs: START,
  lastOpenMs: START + 2000 * M5,
  barCount: 2001,
  ...over,
});

const codes = (
  spec: StrategySpec,
  ds?: DatasetProfile,
  range?: { startMs: number; endMs: number },
) =>
  validateSpec(spec, ds, range)
    .diagnostics.filter((d) => d.severity === "error")
    .map((d) => d.code);

describe("pattern capability registry (AC-002.24)", () => {
  test("the executable list is exactly the engine's candle shapes, each documented", () => {
    expect(EXECUTABLE_PATTERNS.map((p) => p.id)).toEqual([...SHAPE_NAMES]);
    for (const p of EXECUTABLE_PATTERNS) expect(p.definition.length).toBeGreaterThan(5);
  });

  test("every executable pattern compiles in the engine and behaves as its definition says", () => {
    // Two bars per case: [previous, current] as [open, high, low, close].
    const cases: Record<string, { yes: number[][]; no: number[][] }> = {
      "bullish candle": {
        yes: [
          [1, 1, 1, 1],
          [10, 12, 9, 11],
        ],
        no: [
          [1, 1, 1, 1],
          [11, 12, 9, 10],
        ],
      },
      "bearish candle": {
        yes: [
          [1, 1, 1, 1],
          [11, 12, 9, 10],
        ],
        no: [
          [1, 1, 1, 1],
          [10, 12, 9, 11],
        ],
      },
      "bullish engulfing": {
        yes: [
          [11, 11.5, 9.5, 10],
          [9.8, 12, 9.5, 11.2],
        ],
        no: [
          [10, 11.5, 9.5, 11],
          [9.8, 12, 9.5, 11.2],
        ],
      },
      "bearish engulfing": {
        yes: [
          [10, 11.5, 9.5, 11],
          [11.2, 11.5, 9, 9.8],
        ],
        no: [
          [11, 11.5, 9.5, 10],
          [11.2, 11.5, 9, 9.8],
        ],
      },
      "inside bar": {
        yes: [
          [10, 12, 8, 11],
          [10, 11, 9, 10.5],
        ],
        no: [
          [10, 12, 8, 11],
          [10, 13, 9, 10.5],
        ],
      },
      "outside bar": {
        yes: [
          [10, 11, 9, 10.5],
          [10, 12, 8, 11],
        ],
        no: [
          [10, 12, 8, 11],
          [10, 11, 9, 10.5],
        ],
      },
      hammer: {
        yes: [
          [1, 1, 1, 1],
          [10, 10.6, 7, 10.5],
        ],
        no: [
          [1, 1, 1, 1],
          [10, 13, 9.9, 10.5],
        ],
      },
      "shooting star": {
        yes: [
          [1, 1, 1, 1],
          [10.5, 14, 9.9, 10],
        ],
        no: [
          [1, 1, 1, 1],
          [10, 10.6, 7, 10.5],
        ],
      },
      "higher high": {
        yes: [
          [10, 11, 9, 10],
          [10, 12, 9, 10],
        ],
        no: [
          [10, 12, 9, 10],
          [10, 11, 9, 10],
        ],
      },
      "higher low": {
        yes: [
          [10, 11, 9, 10],
          [10, 11, 9.5, 10],
        ],
        no: [
          [10, 11, 9.5, 10],
          [10, 11, 9, 10],
        ],
      },
      "lower high": {
        yes: [
          [10, 12, 9, 10],
          [10, 11, 9, 10],
        ],
        no: [
          [10, 11, 9, 10],
          [10, 12, 9, 10],
        ],
      },
      "lower low": {
        yes: [
          [10, 11, 9.5, 10],
          [10, 11, 9, 10],
        ],
        no: [
          [10, 11, 9, 10],
          [10, 11, 9.5, 10],
        ],
      },
    };
    const bars = (rows: number[][]): Bars =>
      ({
        time: rows.map((_, i) => START + i * M5),
        open: rows.map((r) => r[0]!),
        high: rows.map((r) => r[1]!),
        low: rows.map((r) => r[2]!),
        close: rows.map((r) => r[3]!),
        volume: rows.map(() => 1),
      }) as unknown as Bars;
    for (const p of EXECUTABLE_PATTERNS) {
      const c = cases[p.id];
      expect(c).toBeDefined();
      for (const [rows, want] of [
        [c!.yes, true],
        [c!.no, false],
      ] as const) {
        const compiled = compileRules(
          [
            {
              id: "x",
              category: "structure",
              subject: p.id,
              operator: "is_true",
              value: "",
              join: "IF",
            },
          ],
          new SeriesCache(bars(rows), 0.01),
        );
        expect(compiled.skipped).toEqual([]);
        expect({ p: p.id, got: compiled.groups[0]![0]!.test(1) }).toEqual({ p: p.id, got: want });
      }
    }
  });

  test("concepts are not executable in the engine and carry a focused question", () => {
    for (const c of CONCEPTS) {
      expect(c.question.endsWith("?")).toBe(true);
      for (const alias of c.aliases) {
        const compiled = compileRules(
          [
            {
              id: "x",
              category: "structure",
              subject: alias,
              operator: "is_true",
              value: "",
              join: "IF",
            },
          ],
          new SeriesCache(
            {
              time: [0, 1],
              open: [1, 1],
              high: [1, 1],
              low: [1, 1],
              close: [1, 1],
              volume: [1, 1],
            } as unknown as Bars,
            0.01,
          ),
        );
        // Known engine behaviour, kept for stored strategies: rules.ts runs "doji" as an inside
        // bar. The registry refuses that equivalence (see UNTRUE_ALIASES), so no new strategy
        // is built on it; this assertion keeps the discrepancy visible.
        const expected = alias === "doji" ? 0 : 1;
        expect({ alias, skipped: compiled.skipped.length }).toEqual({ alias, skipped: expected });
      }
    }
  });

  test("the H1 → M15 → M5 description surfaces the four concepts that need definitions", () => {
    const text =
      "On EURUSD, wait for bullish market structure on H1, then price must reach a demand area. " +
      "On M15, wait for a structure shift and then a retest. Enter on M5.";
    const found = findConcepts(text).map((m) =>
      m.kind === "concept" ? m.concept.id : `pattern:${m.pattern.id}`,
    );
    expect(found.sort()).toEqual([
      "demand-supply-area",
      "market-structure",
      "retest",
      "structure-shift",
    ]);
    // "market structure" inside "market structure shift" is one concept, the longer one.
    expect(
      findConcepts("a market structure shift on M15").map(
        (m) => m.kind === "concept" && m.concept.id,
      ),
    ).toEqual(["structure-shift"]);
  });

  test("an untrue engine alias is not offered as a pattern", () => {
    expect(findPattern("doji")).toBeUndefined();
    expect(
      findConcepts("a doji on H1").map((m) => (m.kind === "concept" ? m.concept.id : "pattern")),
    ).toEqual(["doji"]);
    expect(findPattern("pin bar")?.id).toBe("hammer");
  });
});

describe("compiling a staged spec", () => {
  test("compiles to the engine workflow and reproduces the engine fixture's event trace", () => {
    const compiled = compileSpec(topDown());
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const def = compiled.definition!;
    expect(def.workflow).toMatchObject({
      setup: { timeframe: "H1", direction: "long", confirmation: { mode: "on-close" } },
      confluence: { mode: "all", ordered: false, items: [{ id: "A", timeframe: "M15" }] },
      entry: { timeframe: "M5" },
      invalidation: { price: { basis: "close" }, conditions: null },
      expiry: { kind: "bars", timeframe: "H1", bars: 6 },
    });
    // Stage rules carry no timeframe tag: the engine applies the stage's timeframe.
    expect(def.workflow!.setup.conditions[0]!.timeframe).toBeUndefined();
    const ramp = Object.fromEntries(Array.from({ length: 12 }, (_, k) => [60 + k, 0.1]));
    const r = runBacktest({
      strategy: def,
      candles: path({ ...ramp, 84: 0.1, 96: 0.1 }),
      instrument: "BTCUSDT",
      initialCapital: 10_000,
      riskPerTradePct: 1,
      periodStart: new Date(START).toISOString(),
      periodEnd: new Date(START + 360 * M5).toISOString(),
      costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
      timeframes: { executionMs: M5, calendar: "crypto-utc" },
    });
    expect(
      r.diagnostics
        .workflow!.events.filter((e) => e.setup === 1)
        .map((e) => `${e.type}@${e.barIndex}`),
    ).toEqual([
      "setup-detected@71",
      "setup-confirmed@71",
      "confluence-met@86",
      "confluence-confirmed@86",
      "entry-triggered@96",
      "consumed@96",
      "entry-filled@97",
    ]);
  });

  test("a complete staged spec validates and, with a compatible dataset, is ready to backtest", () => {
    expect(validateSpec(topDown()).status).toBe("validated");
    expect(validateSpec(topDown(), dataset()).status).toBe("ready-for-backtesting");
  });

  test("every unstated lifecycle decision is a question, never a default", () => {
    const s = topDown();
    s.workflow!.expiry = null;
    s.workflow!.invalidation = null;
    s.workflow!.setup.confirmation = null;
    s.workflow!.confluence.mode = null;
    const v = validateSpec(s);
    expect(v.status).toBe("needs-clarification");
    const asked = v.diagnostics
      .filter((d) => d.code.startsWith("WORKFLOW_"))
      .map((d) => d.code)
      .sort();
    expect(asked).toEqual([
      "WORKFLOW_CONFIRMATION",
      "WORKFLOW_CONFLUENCE",
      "WORKFLOW_EXPIRY",
      "WORKFLOW_INVALIDATION",
    ]);
    expect(v.diagnostics.find((d) => d.code === "WORKFLOW_EXPIRY")!.message).toMatch(
      /How long does a confirmed setup stay valid/,
    );
    expect(compileSpec(s).definition).toBeNull();
    // "None" is a distinct, explicit choice and does validate.
    s.workflow!.expiry = { kind: "none" };
    s.workflow!.invalidation = { none: true, price: null, rule: null };
    s.workflow!.setup.confirmation = { mode: "on-close" };
    s.workflow!.confluence.mode = "any";
    expect(validateSpec(s).status).toBe("validated");
  });

  test("a missing M5 trigger is asked for (the EURUSD example)", () => {
    const s = topDown();
    s.workflow!.entry.condition = null;
    const v = validateSpec(s);
    expect(v.status).toBe("needs-clarification");
    expect(v.diagnostics.find((d) => d.code === "WORKFLOW_ENTRY_RULE")!.message).toMatch(
      /What exactly triggers the entry/,
    );
  });

  test("flat entry rules and a workflow together are refused (no flattening)", () => {
    const s = topDown();
    s.entry = pat("x", "bullish candle", "exec");
    expect(codes(s)).toContain("FLAT_AND_STAGED");
  });

  test("a stage rule on another stage's timeframe is refused", () => {
    const s = topDown();
    s.workflow!.setup.condition = pat("s1", "bullish candle", "m15");
    expect(codes(s)).toContain("STAGE_CONTEXT");
  });

  test("an unknown pattern is refused rather than invented", () => {
    const s = topDown();
    s.workflow!.confluence.items[0]!.condition = pat("c1", "order block", "m15");
    expect(codes(s)).toContain("UNKNOWN_PATTERN");
  });

  test("top-down order: the setup is above confluence, nothing is below the execution bars", () => {
    const s = topDown();
    s.workflow!.setup.context = "m15";
    s.workflow!.setup.condition = pat("s1", "bullish candle", "m15");
    s.workflow!.confluence.items[0]!.context = "h1";
    s.workflow!.confluence.items[0]!.condition = pat("c1", "higher high", "h1");
    expect(codes(s)).toContain("TOP_DOWN_ORDER");
    const low = topDown();
    low.contexts.push({
      id: "m1",
      timeframe: "M1",
      role: "lower",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
    low.workflow!.entry = {
      label: "M1",
      context: "m1",
      condition: pat("e1", "bullish candle", "m1"),
    };
    expect(codes(low)).toContain("LOWER_TIMEFRAME_UNSUPPORTED");
  });

  test("min-count outside 1..items is refused", () => {
    const s = topDown();
    s.workflow!.confluence.mode = "min-count";
    s.workflow!.confluence.minCount = 2;
    expect(codes(s)).toContain("WORKFLOW_RANGE");
  });
});

describe("same-instrument identity (AC-002.21, fixture 12)", () => {
  test("stages naming another pair, an unmapped provider symbol, or two instruments are refused", () => {
    const fx = () => {
      const s = topDown();
      s.instruments = ["EURUSD"];
      return s;
    };
    const other = fx();
    other.workflow!.instrument = "GBPUSD";
    expect(codes(other)).toContain("SAME_INSTRUMENT");
    const unmapped = fx();
    unmapped.workflow!.instrument = "OANDA:EURUSD";
    expect(codes(unmapped)).toContain("INSTRUMENT_UNMAPPED");
    const mapped = fx();
    mapped.workflow!.instrument = "market_history:EURUSD";
    expect(codes(mapped)).not.toContain("SAME_INSTRUMENT");
    expect(codes(mapped)).not.toContain("INSTRUMENT_UNMAPPED");
    const canonical = fx();
    canonical.workflow!.instrument = "fx_otc:fx_spot:EURUSD";
    expect(codes(canonical)).toEqual([]);
    const two = fx();
    two.instruments = ["EURUSD", "GBPUSD"];
    expect(codes(two)).toContain("SINGLE_INSTRUMENT");
  });

  test("a dataset for a different instrument blocks a staged backtest", () => {
    const s = topDown();
    expect(codes(s, dataset({ instrumentId: "binance:spot:ETHUSDT" }))).toContain(
      "INSTRUMENT_MISMATCH",
    );
  });

  test("references resolve through explicit identity only", () => {
    expect(resolveInstrumentRef("EUR/USD")).toEqual({
      kind: "symbol",
      symbol: "EURUSD",
      venue: null,
      productType: null,
    });
    expect(resolveInstrumentRef("BINANCE:BTCUSDT")).toEqual({
      kind: "unmapped",
      provider: "BINANCE",
      symbol: "BTCUSDT",
    });
  });
});

describe("data compatibility (AC-006.10, fixtures 13 and 14)", () => {
  test("13. a dataset on a higher timeframe than the entry stage is refused, never resampled", () => {
    expect(codes(topDown(), dataset({ intervalMs: 15 * 60_000 }))).toContain("INTERVAL_MISMATCH");
  });

  test("14. a requested range outside the dataset, or too little history, blocks the backtest", () => {
    const s = topDown();
    expect(
      codes(s, dataset(), { startMs: START - 86_400_000, endMs: START + 1000 * M5 }),
    ).toContain("RANGE_NOT_COVERED");
    expect(codes(s, dataset({ lastOpenMs: START + 40 * M5, barCount: 41 }))).toContain(
      "OVERLAP_TOO_SHORT",
    );
    expect(
      validateSpec(s, dataset(), { startMs: START, endMs: START + 1000 * M5 }).readyForBacktest,
    ).toBe(true);
  });
});

describe("round trip and description", () => {
  test("compile → legacy adapter → compile gives the same rules", () => {
    const first = compileSpec(topDown()).definition!;
    const back = specFromDefinition(first);
    back.risk.riskPerTradePct = 1;
    const again = compileSpec(back).definition!;
    // Condition ids gain a "#group" suffix on every compile (they are per expanded
    // occurrence); everything the engine evaluates is identical.
    const strip = (v: unknown) =>
      JSON.parse(
        JSON.stringify(v, (k, x) =>
          k === "id" && typeof x === "string" && x.includes("#") ? undefined : x,
        ),
      );
    expect(canonicalJson(strip(again.workflow))).toBe(canonicalJson(strip(first.workflow)));
    expect(back.workflow!.setup.context).toBe("ctx-h1");
  });

  test("the description states each stage and every open decision", () => {
    const s = topDown();
    s.workflow!.expiry = null;
    const lines = describeSpec(s).join("\n");
    expect(lines).toContain("A. Setup on 1 hour: Bullish candle");
    expect(lines).toContain(
      "B. Confluence after confirmation (all of): 1) M15 higher high on 15 minutes",
    );
    expect(lines).toContain("C. Entry trigger on 5 minutes, only after confluence: Bullish candle");
    expect(lines).toContain("Expiry: not decided yet.");
  });
});
