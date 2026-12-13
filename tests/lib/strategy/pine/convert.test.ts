/**
 * Pine Script import: corpus statuses, exact mappings, request.security temporal semantics
 * (fixture 18), order semantics, repainting findings, limits, and the guarantee that the
 * import never executes source.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runBacktest } from "../../../../src/lib/backtest/engine";
import type { Candle } from "../../../../src/lib/marketData/types";
import { convertPine, sourceFingerprint } from "../../../../src/lib/strategy/pine/convert";
import { parsePine, PINE_LIMITS } from "../../../../src/lib/strategy/pine/parser";
import {
  compileSpec,
  emptySpec,
  validateSpec,
  type StrategySpec,
} from "../../../../src/lib/strategy/spec";
import { CORPUS } from "../../../fixtures/pine/corpus";

const opts = { rightsConfirmed: true, executionTimeframe: "H1" as const, instrument: "BTCUSDT" };
const byName = (name: string) => CORPUS.find((c) => c.name === name)!.source;
const convert = (name: string) => convertPine(byName(name), opts);

describe("corpus statuses", () => {
  for (const entry of CORPUS) {
    test(`${entry.name} → ${entry.status}`, () => {
      const { report } = convertPine(entry.source, opts);
      expect({ name: entry.name, status: report.status }).toEqual({
        name: entry.name,
        status: entry.status,
      });
      // Every non-info finding carries real line numbers.
      for (const f of report.findings) {
        if (f.code === "RIGHTS") continue;
        expect(f.lines[0]).toBeGreaterThanOrEqual(1);
        expect(f.lines[1]).toBeGreaterThanOrEqual(f.lines[0]);
      }
    });
  }
});

describe("exact mappings", () => {
  test("EMA cross with percent exits compiles to the same rules the builder writes", () => {
    const { spec, report } = convert("ema-cross-with-percent-exits");
    expect(report.version).toBe(5);
    expect(report.scriptType).toBe("strategy");
    expect(report.fingerprint).toBe(sourceFingerprint(byName("ema-cross-with-percent-exits")));
    expect(spec!.direction).toBe("long");
    expect(spec!.entry).toMatchObject({
      kind: "rule",
      selection: {
        indicatorId: "ema",
        params: { period: 9 },
        operator: "crosses_above",
        valueId: "ema",
        valueParams: { period: 21 },
      },
      context: "exec",
    });
    expect(spec!.exit).toMatchObject({ kind: "rule", selection: { operator: "crosses_below" } });
    expect(spec!.risk.stop).toEqual({ kind: "percent", pct: 1 });
    expect(spec!.risk.target).toEqual({ kind: "percent", pct: 2 });
    expect(spec!.origins["entry"]).toEqual({ origin: "pine", lines: [7, 8] });
    expect(report.findings.filter((f) => f.code === "INPUT_DEFAULT")).toHaveLength(2);
    const def = compileSpec(spec!).definition!;
    expect(def.entryConditions[0]).toMatchObject({
      subject: "EMA(9)",
      operator: "crosses_above",
      value: "EMA(21)",
    });
    expect(def.risk.stopLoss).toBe("1%");
  });

  test("ta.highest(high, n)[1] is the engine's N-bar swing high; without [1] it is not", () => {
    expect(convert("breakout-swing-high").spec!.entry).toMatchObject({
      selection: {
        indicatorId: "levels",
        operator: "above",
        valueId: "swing-high",
        valueParams: { lookback: 20 },
      },
    });
    const current = convert("breakout-including-current-bar").report;
    expect(current.findings.map((f) => f.code)).toContain("LEVEL_CURRENT_BAR");
  });

  test(">= is mapped with a warning; == is refused", () => {
    const r = convert("or-equal-comparison").report;
    expect(r.findings.find((f) => f.code === "OR_EQUAL")?.kind).toBe("warning");
    const eq = convertPine(
      '//@version=5\nstrategy("eq")\nif ta.rsi(close, 14) == 50\n    strategy.entry("L", strategy.long)',
      opts,
    );
    expect(eq.report.findings.map((f) => f.code)).toContain("EQUALITY");
  });

  test("close > open becomes the bullish candle pattern", () => {
    expect(convert("bullish-candle-pattern").spec!.entry).toMatchObject({
      kind: "all",
      children: [
        { kind: "pattern", pattern: "bullish candle" },
        { kind: "rule", selection: { indicatorId: "rsi" } },
      ],
    });
  });

  test("parameters outside the vocabulary's range need manual editing, never clamping", () => {
    const r = convertPine(
      '//@version=5\nstrategy("x")\nif ta.crossover(close, ta.ema(close, 3))\n    strategy.entry("L", strategy.long)',
      opts,
    );
    expect(r.report.status).toBe("needs-manual-editing");
    expect(r.report.findings.find((f) => f.code === "PARAMETER")!.message).toMatch(/period/i);
  });
});

describe("fixture 18: request.security keeps its temporal semantics", () => {
  test("lookahead_on with [1] → the latest completed daily bar, no warning", () => {
    const { spec, report } = convert("mtf-lookahead-on-with-offset");
    expect(report.timeframeRequests[0]).toMatchObject({
      timeframe: "D1",
      lookahead: "on",
      historyOffset: 1,
      mapped: { offset: 0 },
    });
    expect(spec!.contexts.find((c) => c.id === "pine-d1")).toMatchObject({
      timeframe: "D1",
      policy: { mode: "confirmed", offset: 0 },
    });
    expect(report.findings.some((f) => f.kind === "repaint" || f.kind === "lookahead")).toBe(false);
  });

  test("default lookahead → same historical value, with a realtime-repaint warning", () => {
    const { report } = convert("mtf-default-lookahead");
    expect(report.timeframeRequests[0]).toMatchObject({
      lookahead: "default",
      mapped: { offset: 0 },
    });
    expect(report.findings.find((f) => f.code === "REALTIME_REPAINT")?.kind).toBe("repaint");
  });

  test("lookahead_off with [1] → one completed bar further back", () => {
    const { spec, report } = convert("mtf-lookahead-off-with-offset");
    expect(report.timeframeRequests[0]!.mapped).toEqual({ offset: 1 });
    expect(spec!.contexts.find((c) => c.id === "pine-d1-o1")).toMatchObject({
      policy: { mode: "confirmed", offset: 1 },
    });
  });

  test("lookahead_on without [1] is a lookahead finding and blocks validation", () => {
    const { spec, report } = convert("mtf-lookahead-on-future-leak");
    expect(report.findings.find((f) => f.kind === "lookahead")).toMatchObject({
      code: "LOOKAHEAD",
      lines: [3, 3],
    });
    const v = validateSpec(spec!);
    expect(v.diagnostics.some((d) => d.code === "LOOKAHEAD" && d.stage === "lookahead")).toBe(true);
    expect(v.valid).toBe(false);
  });

  test("other symbols, gaps_on, lower-timeframe requests and mixed-timeframe comparisons are reported", () => {
    expect(convert("other-symbol").report.findings.map((f) => f.code)).toContain("OTHER_SYMBOL");
    expect(convert("gaps-on").report.findings.map((f) => f.code)).toContain("GAPS_ON");
    expect(convert("lower-timeframe-request").report.findings.map((f) => f.code)).toContain(
      "LOWER_TF",
    );
    expect(convert("mtf-mixed-timeframe-compare").report.findings.map((f) => f.code)).toContain(
      "MIXED_TIMEFRAMES",
    );
  });

  test("and across timeframes keeps each rule on its own timeframe", () => {
    const { spec } = convert("mtf-and-across-timeframes");
    expect(spec!.entry).toMatchObject({
      kind: "all",
      children: [{ context: "pine-d1" }, { context: "exec" }],
    });
  });

  test("the converted daily rule runs exactly like the same rule built visually", () => {
    const H = 3_600_000;
    const candles: Candle[] = [];
    const day20 = 20 * 24;
    for (let i = 0; i < 26 * 24; i += 1) {
      const p = (k: number) =>
        k < day20
          ? 100 + ((k % 2) - 0.5) * 0.2
          : k < day20 + 24
            ? 100 + ((k - day20 + 1) / 24) * 12
            : 112;
      const c = p(i);
      const o = i === 0 ? c : p(i - 1);
      candles.push([
        Date.UTC(2025, 0, 1) + i * H,
        o,
        Math.max(o, c) + 0.3,
        Math.min(o, c) - 0.3,
        c,
        10,
      ]);
    }
    const run = (spec: StrategySpec) =>
      runBacktest({
        strategy: compileSpec(spec).definition!,
        candles,
        instrument: "BTCUSDT",
        initialCapital: 10_000,
        riskPerTradePct: 1,
        periodStart: new Date(candles[0]![0]).toISOString(),
        periodEnd: new Date(candles[candles.length - 1]![0] + H).toISOString(),
        costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
        timeframes: { executionMs: H, calendar: "crypto-utc" },
      });
    const pine = convert("mtf-lookahead-on-with-offset").spec!;
    pine.origins["pine.review"] = { origin: "user" };
    const visual = emptySpec("visual", "H1");
    Object.assign(visual, { name: pine.name, instruments: ["BTCUSDT"], direction: "long" });
    visual.contexts.push({
      id: "d",
      timeframe: "D1",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
    visual.entry = {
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
    visual.risk = {
      ...visual.risk,
      stop: pine.risk.stop,
      target: pine.risk.target,
      riskPerTradePct: 1,
    };
    const a = run(pine);
    const b = run(visual);
    expect(a.trades.length).toBeGreaterThan(0);
    expect(a.trades).toEqual(b.trades);
    // The first fill is at the open after day 20 closes: no daily value leaks earlier.
    expect(a.trades[0]!.entryTime).toBe(new Date(Date.UTC(2025, 0, 22)).toISOString());
  });
});

describe("order semantics and clarifications", () => {
  test("the report states the fill model and the stop-before-target assumption", () => {
    const { report } = convert("ema-cross-with-percent-exits");
    expect(report.orderSemantics.join(" ")).toMatch(/open of the bar after the signal bar/);
    expect(report.orderSemantics.join(" ")).toMatch(/stop was hit first/);
  });

  test("process_orders_on_close and pyramiding are refused as non-equivalent", () => {
    const codes = convert("process-orders-on-close").report.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(["ORDERS_ON_CLOSE", "PYRAMIDING"]));
  });

  test("a stateful var/:= sequence is not converted and points to the staged workflow", () => {
    const { report } = convert("stateful-setup-machine");
    const f = report.findings.find((x) => x.code === "STATEFUL")!;
    expect(f.message).toMatch(/staged workflow/);
    expect(f.lines).toEqual([3, 3]);
  });

  test("an indicator asks which condition is the entry; both directions ask which to keep", () => {
    expect(convert("indicator-only").spec!.unresolved.map((u) => u.path)).toContain("entry");
    const both = convert("both-directions").spec!;
    expect(both.direction).toBeNull();
    expect(both.unresolved.map((u) => u.path)).toContain("direction");
  });

  test("an imported spec cannot run until the conversion is reviewed", () => {
    const { spec } = convert("ema-cross-with-percent-exits");
    expect(validateSpec(spec!).diagnostics.map((d) => d.code)).toContain("PINE_REVIEW");
    spec!.origins["pine.review"] = { origin: "user" };
    expect(validateSpec(spec!).status).toBe("validated");
  });

  test("without an instrument the import asks for one", () => {
    const r = convertPine(byName("ema-cross-with-percent-exits"), {
      rightsConfirmed: true,
      executionTimeframe: "H1",
    });
    expect(r.spec!.unresolved.map((u) => u.path)).toContain("instruments");
  });
});

describe("safety and limits", () => {
  test("nothing is analysed until the user confirms their right to the script", () => {
    const r = convertPine(byName("ema-cross-with-percent-exits"), {
      ...opts,
      rightsConfirmed: false,
    });
    expect(r.report.status).toBe("rejected");
    expect(r.spec).toBeNull();
  });

  test("oversized and over-long scripts are rejected before parsing", () => {
    const big = "//@version=5\n" + "x = 1\n".repeat(PINE_LIMITS.maxLines + 1);
    expect(convertPine(big, opts).report.status).toBe("rejected");
    const huge = "//@version=5\n// " + "a".repeat(PINE_LIMITS.maxBytes);
    expect(convertPine(huge, opts).report.status).toBe("rejected");
  });

  test("deep nesting is bounded", () => {
    const deep = `//@version=5\nstrategy("d")\nx = ${"(".repeat(400)}1${")".repeat(400)}`;
    expect(() => parsePine(deep)).not.toThrow();
    expect(convertPine(deep, opts).report.findings.some((f) => f.code === "SYNTAX")).toBe(true);
  });

  test("the spec keeps a fingerprint and line numbers, never the source text", () => {
    const src = byName("hostile-looking-text-is-only-data");
    const { spec } = convertPine(src, opts);
    const json = JSON.stringify(spec);
    expect(json).not.toContain("rmSync");
    expect(json).not.toContain("process.exit");
    expect(spec!.creation.pine!.fingerprint).toBe(sourceFingerprint(src));
  });

  test("the Pine modules contain no code-execution primitive", () => {
    const dir = join(import.meta.dir, "../../../../src/lib/strategy/pine");
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect({
        file,
        hit:
          /\beval\s*\(|new\s+Function\b|\bFunction\s*\(|\bimport\s*\(|\brequire\s*\(|\bfetch\s*\(|XMLHttpRequest|WebSocket|setTimeout\s*\(\s*["'`]/.exec(
            text,
          )?.[0] ?? null,
      }).toEqual({ file, hit: null });
    }
  });

  test("conversion is deterministic", () => {
    for (const entry of CORPUS) {
      expect(JSON.stringify(convertPine(entry.source, opts))).toBe(
        JSON.stringify(convertPine(entry.source, opts)),
      );
    }
  });
});
