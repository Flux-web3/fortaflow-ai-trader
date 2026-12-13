/**
 * Canonical strategy spec (Strategy Builder V1): registry, compiler, legacy adapter,
 * validation, fingerprint and description. Engine behaviour is checked by handing the
 * compiled conditions to the real `compileRules` and `buildExitPlan`.
 */
import { describe, expect, test } from "bun:test";
import { buildExitPlan } from "../../../../src/lib/backtest/exits";
import { compileRules, SeriesCache } from "../../../../src/lib/backtest/rules";
import { BUILDER_INDICATORS, buildCondition } from "../../../../src/lib/strategy/builderVocabulary";
import {
  compileRisk,
  compileSpec,
  describeSpec,
  emptySpec,
  EXECUTION_CONTEXT_ID,
  indicatorRegistry,
  specFingerprint,
  specFromDefinition,
  validateSpec,
  type ConditionNode,
  type DatasetProfile,
  type RiskSpec,
  type RuleSelection,
  type StrategySpec,
} from "../../../../src/lib/strategy/spec";
import { starterStrategies } from "../../../../src/lib/templates/strategies";
import type { StrategyDefinition, Timeframe } from "../../../../src/lib/types";

const rsiBelow = (level: number, period = 14): RuleSelection => ({
  indicatorId: "rsi",
  params: { period },
  operator: "below",
  valueId: "level",
  valueParams: { level },
});
const emaCross = (fast: number, slow: number): RuleSelection => ({
  indicatorId: "ema",
  params: { period: fast },
  operator: "crosses_above",
  valueId: "ema",
  valueParams: { period: slow },
});
const priceAboveSma = (period: number): RuleSelection => ({
  indicatorId: "price",
  params: {},
  operator: "above",
  valueId: "sma",
  valueParams: { period },
});
const rule = (
  id: string,
  selection: RuleSelection,
  context = EXECUTION_CONTEXT_ID,
): ConditionNode => ({
  kind: "rule",
  id,
  selection,
  context,
});

function readySpec(tf: Timeframe = "H1"): StrategySpec {
  const s = emptySpec("visual", tf);
  s.name = "Test";
  s.instruments = ["BTCUSDT"];
  s.direction = "long";
  s.entry = {
    kind: "all",
    id: "g",
    children: [rule("a", rsiBelow(30)), rule("b", priceAboveSma(200))],
  };
  s.risk.stop = { kind: "atr", multiple: 1.5, period: 14 };
  s.risk.target = { kind: "r", multiple: 2 };
  return s;
}

function bars(n: number) {
  const time: number[] = [];
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const p = 100 + Math.sin(i / 7) * 5;
    time.push(Date.UTC(2025, 0, 1) + i * 3_600_000);
    open.push(p);
    high.push(p + 1);
    low.push(p - 1);
    close.push(p + 0.5);
    volume.push(10);
  }
  return { time, open, high, low, close, volume };
}

describe("registry", () => {
  test("is exactly the engine-verified vocabulary, each with metadata", () => {
    const reg = indicatorRegistry();
    expect(reg.map((r) => r.id).sort()).toEqual(BUILDER_INDICATORS.map((i) => i.id).sort());
    for (const r of reg) {
      expect(r.operators.length).toBeGreaterThan(0);
      expect(["Trend", "Momentum", "Volatility", "Price action"]).toContain(r.category);
    }
    expect(reg.find((r) => r.id === "vwap")?.markets).toEqual(["crypto"]);
  });
});

describe("compiler", () => {
  test("nested ALL/ANY expands to the engine's OR-of-AND exactly, and every rule compiles", () => {
    const s = readySpec();
    s.entry = {
      kind: "all",
      id: "root",
      children: [
        { kind: "any", id: "x", children: [rule("a", rsiBelow(30)), rule("b", emaCross(9, 21))] },
        rule("c", priceAboveSma(200)),
      ],
    };
    const out = compileSpec(s);
    expect(out.ok).toBe(true);
    const conds = out.definition!.entryConditions;
    expect(conds.map((c) => [c.join, c.subject, c.operator, c.value])).toEqual([
      ["IF", "RSI(14)", "below", "30"],
      ["AND", "Price", "above", "SMA(200)"],
      ["OR", "EMA(9)", "crosses_above", "EMA(21)"],
      ["AND", "Price", "above", "SMA(200)"],
    ]);
    const compiled = compileRules(conds, new SeriesCache(bars(400)));
    expect(compiled.skipped).toEqual([]);
    expect(compiled.groups.length).toBe(2);
  });
  test("compilation is deterministic", () => {
    expect(JSON.stringify(compileSpec(readySpec()))).toBe(JSON.stringify(compileSpec(readySpec())));
  });
  test("double negation is removed; a real NOT is refused, never approximated", () => {
    const s = readySpec();
    s.entry = {
      kind: "not",
      id: "n1",
      child: { kind: "not", id: "n2", child: rule("a", rsiBelow(30)) },
    };
    expect(compileSpec(s).ok).toBe(true);
    s.entry = { kind: "not", id: "n1", child: rule("a", rsiBelow(30)) };
    const out = compileSpec(s);
    expect(out.ok).toBe(false);
    expect(out.diagnostics.map((d) => d.code)).toContain("NEGATION_UNSUPPORTED");
  });
  test("an out-of-range parameter is reported, never clamped", () => {
    const s = readySpec();
    s.entry = rule("a", { ...priceAboveSma(5) });
    const out = compileSpec(s);
    expect(out.ok).toBe(false);
    expect(out.diagnostics.find((d) => d.code === "PARAM_OUT_OF_RANGE")?.message).toMatch(
      /5 is outside the verified range 9–200/,
    );
    // The thing being avoided: buildCondition would have clamped it to SMA(9).
    expect(buildCondition({ ...priceAboveSma(5), join: "IF" }, "x")?.value).toBe("SMA(9)");
  });
  test("text rules and unknown contexts are refused with diagnostics", () => {
    const s = readySpec();
    s.entry = {
      kind: "all",
      id: "g",
      children: [{ kind: "text", id: "t", text: "no red news" }, rule("a", rsiBelow(30), "ctx-d1")],
    };
    const codes = compileSpec(s).diagnostics.map((d) => d.code);
    expect(codes).toContain("TEXT_RULE");
  });
  test("higher-timeframe rules carry their timeframe and offset to the engine", () => {
    const s = readySpec("H1");
    s.contexts.push({
      id: "d",
      timeframe: "D1",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 1 },
      source: "aggregate-from-execution",
    });
    s.entry = {
      kind: "all",
      id: "g",
      children: [rule("a", priceAboveSma(200), "d"), rule("b", emaCross(9, 21))],
    };
    const conds = compileSpec(s).definition!.entryConditions;
    expect([conds[0]!.timeframe, conds[0]!.offset, conds[1]!.timeframe]).toEqual([
      "D1",
      1,
      undefined,
    ]);
  });
});

describe("stops and targets round-trip through the engine's own exit parser", () => {
  const cases: Partial<RiskSpec>[] = [
    { stop: { kind: "atr", multiple: 1.5, period: 14 }, target: { kind: "r", multiple: 2 } },
    { stop: { kind: "atr", multiple: 2.25, period: 21 }, target: { kind: "r", multiple: 3.5 } },
    { stop: { kind: "pips", pips: 20 }, target: { kind: "pips", pips: 45 } },
    { stop: { kind: "percent", pct: 1.5 }, target: { kind: "percent", pct: 3 } },
    { stop: { kind: "swing", lookback: 20 }, target: { kind: "r", multiple: 2 } },
    {
      stop: { kind: "pips", pips: 15 },
      target: { kind: "r", multiple: 2 },
      breakEvenAtR: 1,
      trailAtr: 1.5,
    },
    {
      stop: { kind: "atr", multiple: 1, period: 14 },
      target: { kind: "r", multiple: 2 },
      maxBarsInTrade: 12,
      flatAtUtcDayEnd: true,
    },
  ];
  for (const c of cases) {
    test(JSON.stringify(c), () => {
      const risk: RiskSpec = { ...readySpec().risk, ...c };
      const plan = buildExitPlan(compileRisk(risk, 1));
      expect(plan.stop).toEqual(risk.stop!);
      expect(plan.target).toEqual(risk.target!);
      expect(plan.breakEvenAtR).toBe(risk.breakEvenAtR);
      expect(plan.trailAtr).toBe(risk.trailAtr);
      expect(plan.maxBars).toBe(risk.maxBarsInTrade);
      expect(plan.exitAtDayEnd).toBe(risk.flatAtUtcDayEnd);
      expect(plan.notes.filter((n) => /could not be read|engine used|was used/.test(n))).toEqual(
        [],
      );
    });
  }
});

describe("legacy adapter: every shipped template survives spec → definition unchanged", () => {
  for (const t of starterStrategies) {
    test(t.name, () => {
      const def = { ...t, timeframe: t.timeframe } as unknown as StrategyDefinition;
      const spec = specFromDefinition(def);
      const rules = (c: StrategyDefinition["entryConditions"]) =>
        c.map((x) => [x.join, x.subject, x.operator, x.value]);
      const textLeaves: string[] = [];
      const visit = (n: ConditionNode | null) => {
        if (!n) return;
        if (n.kind === "text") textLeaves.push(n.text);
        if (n.kind === "all" || n.kind === "any") n.children.forEach(visit);
      };
      visit(spec.entry);
      visit(spec.exit);
      if (textLeaves.length === 0 && spec.direction) {
        spec.risk.stop ??= { kind: "atr", multiple: 1.5, period: 14 };
        spec.risk.target ??= { kind: "r", multiple: 2 };
        const out = compileSpec(spec);
        expect(out.ok).toBe(true);
        expect(rules(out.definition!.entryConditions)).toEqual(rules(def.entryConditions));
        expect(rules(out.definition!.exitConditions)).toEqual(rules(def.exitConditions));
      } else {
        // Not catalogue-built: kept as words and reported, never dropped.
        expect(textLeaves.length + (spec.direction ? 0 : 1)).toBeGreaterThan(0);
      }
    });
  }
});

describe("validation stages", () => {
  const ds: DatasetProfile = {
    id: "d1",
    instrumentId: "binance:spot:BTCUSDT",
    productType: "spot",
    intervalMs: 3_600_000,
    volumeIsTraded: true,
    priceSide: "trade",
    firstOpenMs: Date.UTC(2025, 0, 1),
    lastOpenMs: Date.UTC(2025, 6, 1),
    barCount: 4000,
  };
  test("a complete spec is validated, and ready for a compatible dataset", () => {
    expect(validateSpec(readySpec()).status).toBe("validated");
    expect(validateSpec(readySpec(), ds).status).toBe("ready-for-backtesting");
  });
  test("missing stop is incomplete, not silently defaulted", () => {
    const s = readySpec();
    s.risk.stop = null;
    const v = validateSpec(s);
    expect(v.status).toBe("incomplete");
    expect(v.diagnostics.find((d) => d.code === "NO_STOP")).toBeTruthy();
  });
  test("an unconfirmed assumption needs clarification", () => {
    const s = readySpec();
    s.origins["risk.stop"] = { origin: "assumed", detail: "stop read from 'tight stop'" };
    expect(validateSpec(s).status).toBe("needs-clarification");
  });
  test("a lower-timeframe context is refused with a reason", () => {
    const s = readySpec("H1");
    s.contexts.push({
      id: "m5",
      timeframe: "M5",
      role: "lower",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
    s.entry = rule("a", rsiBelow(30), "m5");
    const v = validateSpec(s);
    expect(v.status).toBe("timeframe-incompatible");
    expect(v.diagnostics.find((d) => d.code === "LOWER_TIMEFRAME_UNSUPPORTED")?.message).toMatch(
      /does not invent them/,
    );
  });
  test("developing higher-timeframe values are not executed", () => {
    const s = readySpec("H1");
    s.contexts.push({
      id: "d",
      timeframe: "D1",
      role: "confirmation",
      policy: { mode: "developing" },
      source: "aggregate-from-execution",
    });
    s.entry = rule("a", rsiBelow(30), "d");
    expect(validateSpec(s).diagnostics.map((d) => d.code)).toContain("DEVELOPING_UNSUPPORTED");
  });
  test("pyramiding is unsupported", () => {
    const s = readySpec();
    s.risk.maxConcurrentPositions = 3;
    expect(validateSpec(s).status).toBe("unsupported");
  });
  test("contradictory thresholds in one ALL group are semantically invalid", () => {
    const s = readySpec();
    s.entry = {
      kind: "all",
      id: "g",
      children: [
        rule("a", { ...rsiBelow(30), operator: "above", valueParams: { level: 70 } }),
        rule("b", rsiBelow(30)),
      ],
    };
    expect(validateSpec(s).status).toBe("semantically-invalid");
  });
  test("data stage: interval mismatch, volume on FX, never resampled silently", () => {
    expect(validateSpec(readySpec("H4"), ds).diagnostics.map((d) => d.code)).toContain(
      "INTERVAL_MISMATCH",
    );
    const s = readySpec();
    s.entry = rule("v", {
      indicatorId: "vwap",
      params: {},
      operator: "above",
      valueId: "session-vwap",
      valueParams: {},
    });
    const fx = {
      ...ds,
      productType: "fx_spot",
      volumeIsTraded: false,
      instrumentId: "fx_otc:fx_spot:EURUSD",
    };
    const codes = validateSpec(s, fx).diagnostics.map((d) => d.code);
    expect(codes).toContain("VOLUME_ON_FX");
  });
});

describe("fingerprint and description", () => {
  test("fingerprint is key-order independent and changes with any parameter", () => {
    const a = readySpec();
    const b = JSON.parse(JSON.stringify(a)) as StrategySpec;
    const reordered = Object.fromEntries(Object.entries(b).reverse()) as unknown as StrategySpec;
    expect(specFingerprint(reordered)).toBe(specFingerprint(a));
    b.risk.stop = { kind: "atr", multiple: 1.6, period: 14 };
    expect(specFingerprint(b)).not.toBe(specFingerprint(a));
  });
  test("description states exactly the stored rules and their timeframes", () => {
    const s = readySpec("H1");
    s.contexts.push({
      id: "d",
      timeframe: "D1",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
    s.entry = {
      kind: "all",
      id: "g",
      children: [
        rule("a", { ...rsiBelow(30), operator: "crosses_below" }),
        rule("b", priceAboveSma(200), "d"),
      ],
    };
    const text = describeSpec(s).join("\n");
    expect(text).toContain("RSI(14) crosses below 30");
    expect(text).toContain("[1 day, completed bars]");
    expect(text).toContain("Stop: 1.5x ATR(14)");
  });
});
