/**
 * Scores the KEYWORD READER (not a model) on the deterministic evaluation dataset. No
 * model is called here: the Edge Function's model path needs an operator-configured key
 * and is not exercised by this test; the same `evaluate` can score it when configured.
 */
import { describe, expect, test } from "bun:test";
import { evaluate, evaluateCase, readTopDown } from "../../../../src/lib/strategy/spec";
import { STRATEGY_EVAL_CASES } from "../../../fixtures/eval/strategyDescriptions";

describe("strategy-description evaluation (keyword reader)", () => {
  const report = evaluate(STRATEGY_EVAL_CASES, readTopDown);

  test("the dataset is substantial and ids are unique", () => {
    expect(STRATEGY_EVAL_CASES.length).toBeGreaterThanOrEqual(18);
    expect(new Set(STRATEGY_EVAL_CASES.map((c) => c.id)).size).toBe(STRATEGY_EVAL_CASES.length);
  });

  test("the reader invents nothing on any case", () => {
    expect(
      report.cases.filter((c) => c.fabricated.length).map((c) => [c.id, c.fabricated]),
    ).toEqual([]);
  });

  test("the reader asks every required question", () => {
    expect(
      report.cases.filter((c) => c.missedQuestions.length).map((c) => [c.id, c.missedQuestions]),
    ).toEqual([]);
  });

  test("no extraction contradicts the expected reading, and recall is reported", () => {
    expect(report.cases.filter((c) => c.wrong.length).map((c) => [c.id, c.wrong])).toEqual([]);
    expect(report.recall).toBe(1);
  });

  test("the scorer itself catches fabrication and missed questions", () => {
    const liar = () => {
      const r = readTopDown("EURUSD long: bullish candle on H1 then bullish candle on M5");
      r.model.setup.rules.leaves.push({ kind: "pattern", pattern: "inside bar" });
      return { model: r.model, questions: [] };
    };
    const res = evaluateCase(STRATEGY_EVAL_CASES[0]!, liar);
    expect(res.fabricated.length).toBeGreaterThan(0);
    expect(res.missedQuestions.length).toBeGreaterThan(0);
  });
});
