/**
 * Decision A + E: the stop-first same-bar rule is unchanged, and how many trades it decided is
 * disclosed. These tests pin both halves: the count is read from what the engine recorded, a
 * run without recorded exit reasons is "not recorded" and never "0", and the rule itself (and
 * so every stored result) is untouched.
 */
import { describe, expect, test } from "bun:test";

import { runBacktest } from "../../src/lib/backtest/engine.ts";
import {
  combineSameBar,
  SAME_BAR_EXIT_REASON,
  sameBarCountText,
  sameBarDisclosure,
  sameBarFromCounts,
  sameBarSentence,
  storedRunSameBar,
} from "../../src/lib/backtest/sameBar.ts";
import { FILL_RULES } from "../../src/lib/backtest/fillModel.ts";
import { runStressSuite } from "../../src/lib/stress/scenarios.ts";
import {
  crossBar,
  crossUp,
  flat,
  longStrategy,
  NO_COSTS,
  runInput,
  toCandles,
  type BarSpec,
} from "./fixtures.ts";

const bar = (open: number, high: number, low: number, close: number): BarSpec => ({
  open,
  high,
  low,
  close,
});

const reasons = (...r: string[]) => r.map((exitReason) => ({ exitReason }));

describe("sameBarDisclosure", () => {
  test("counts only stop-same-bar-as-target exits, with a one-decimal share", () => {
    const d = sameBarDisclosure(reasons("stop", SAME_BAR_EXIT_REASON, "target", "time-exit"));
    expect(d).toEqual({ affected: 1, total: 4, sharePct: 25, unrecorded: 0 });
    expect(sameBarCountText(d)).toBe("1 of 4 trades (25.0%)");
    expect(sameBarCountText(sameBarFromCounts(1, 300))).toBe("1 of 300 trades (0.3%)");
  });

  test("a stored run without per-trade exit reasons is NOT RECORDED, never zero", () => {
    const d = storedRunSameBar({ trades: [{}, {}, {}], diagnostics: null });
    expect(d).toEqual({ affected: 0, total: 0, sharePct: null, unrecorded: 3 });
    expect(sameBarSentence(d)).toContain("cannot be stated");
    expect(sameBarSentence(d)).not.toContain("decided nothing");
  });

  test("a partial exit-reason list is not used as if it were complete", () => {
    const d = storedRunSameBar({
      trades: [{}, {}, {}],
      diagnostics: { tradeDetails: reasons(SAME_BAR_EXIT_REASON) },
    });
    expect(d.unrecorded).toBe(3);
    expect(d.total).toBe(0);
  });

  test("pooling keeps unrecorded trades separate from the counted base", () => {
    const pooled = combineSameBar([
      sameBarDisclosure(reasons(SAME_BAR_EXIT_REASON, "stop")),
      storedRunSameBar({ trades: [{}, {}], diagnostics: {} }),
    ]);
    expect(pooled).toEqual({ affected: 1, total: 2, sharePct: 50, unrecorded: 2 });
    const text = sameBarSentence(pooled, "the pooled trades");
    expect(text).toContain("1 of 2 trades (50.0%) in the pooled trades");
    expect(text).toContain("2 trades come from runs saved before exit reasons were recorded");
  });

  test("the sentence names the rule and the fill model, and says the alternative is not shown", () => {
    const text = sameBarSentence(sameBarFromCounts(2, 10));
    expect(text).toContain("the stop was assumed to fill first");
    expect(text).toContain("fill model fm-1");
    expect(text).toContain("the results shown do not include that alternative");
  });

  test("no trades and no affected trades read differently", () => {
    expect(sameBarSentence(sameBarFromCounts(0, 0))).toContain("No trades in this run");
    expect(sameBarSentence(sameBarFromCounts(0, 5))).toContain("No trade in this run closed");
  });
});

describe("decision A: the rule itself is unchanged", () => {
  test("fill model still states stop-first for same-bar ambiguity", () => {
    const rule = FILL_RULES.find((r) => r.id === "same-bar-ambiguity");
    expect(rule?.rule).toContain("the STOP is assumed to fill first");
  });
});

describe("engine runs: the disclosure reads what the engine recorded", () => {
  // One entry, then a bar whose range covers both the stop (−200 pips) and the 2R target.
  const candles = toCandles([
    ...flat(1990, 40),
    crossBar(),
    bar(2001, 2001.5, 2000.5, 2001.2),
    bar(2001.2, 2006, 1998, 2003),
    ...Array.from({ length: 20 }, () => bar(2003, 2003.3, 2002.7, 2003)),
  ]);
  const strategy = longStrategy([crossUp(2000)], { stopLoss: "200 pips", takeProfit: "2R" });
  const input = runInput(strategy, candles, { costs: NO_COSTS });

  test("a same-bar bar is counted on the run and in the stress baseline", () => {
    const r = runBacktest(input);
    const d = storedRunSameBar(r);
    expect(d.total).toBe(r.trades.length);
    expect(d.affected).toBe(1);
    expect(d.unrecorded).toBe(0);

    const suite = runStressSuite({
      rules: strategy,
      executionMs: 3_600_000,
      candles,
      instrument: input.instrument,
      initialCapital: input.initialCapital,
      riskPerTradePct: input.riskPerTradePct,
      periodStart: new Date(candles[0]![0]).toISOString(),
      periodEnd: new Date(candles[candles.length - 1]![0] + 3_600_000).toISOString(),
      costs: NO_COSTS,
    });
    expect(suite.baseline.sameBarStops).toBe(1);
    for (const o of suite.outcomes) {
      if (o.status === "ran") {
        expect(o.delta.sameBarStops).toBe(o.metrics.sameBarStops - 1);
      }
    }
  });
});
