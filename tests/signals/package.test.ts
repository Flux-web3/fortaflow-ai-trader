/** The public surface SPATIUM builds against: every name in the README exists. */
import { expect, test } from "bun:test";
import * as E from "../../packages/engine/src/index";

test("the engine package exports the documented API", () => {
  for (const name of [
    "interpret",
    "asInterpretInput",
    "fromParsed",
    "emptyDraft",
    "startInterview",
    "openQuestions",
    "applyAnswer",
    "readyForReview",
    "toStrategyInput",
    "emptySpec",
    "compileSpec",
    "validateSpec",
    "runBacktest",
    "evaluateSignals",
    "closedBarsOnly",
    "aggregate",
    "alignAsOf",
    "plannedVsActual",
    "tallyChecks",
  ]) {
    expect(typeof (E as Record<string, unknown>)[name]).toBe("function");
  }
  expect(E.ENGINE_VERSION).toBe("1.5.0");
  expect(E.SIGNALS_VERSION).toBe("1.0.0");
  expect(E.PVA_VERSION).toBe("pva-1");
});
