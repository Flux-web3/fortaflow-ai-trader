/**
 * FFB-053 risk precedence for a backtest run: override → strategy → profile → fallback.
 * The function is pure; the form derives its value from it on every render, so these
 * cases are also the guarantees that a late query cannot overwrite what was typed.
 */
import { describe, expect, test } from "bun:test";
import { RISK_FORM_FALLBACK, resolveRisk } from "../../../src/lib/backtest/riskPrecedence.ts";

describe("resolveRisk", () => {
  test("a typed override wins over strategy and profile, and is shown exactly as typed", () => {
    const r = resolveRisk({ override: "0.25", strategyRisk: 0.5, profileRisk: 2 });
    expect(r).toMatchObject({ value: 0.25, display: "0.25", source: "override" });
  });

  test("an override mid-edit (empty or invalid) stays the trader's text and has no value", () => {
    expect(resolveRisk({ override: "", strategyRisk: 0.5 })).toMatchObject({
      value: null,
      display: "",
      source: "override",
    });
    expect(resolveRisk({ override: "0", profileRisk: 1 }).value).toBeNull();
    expect(resolveRisk({ override: "101", profileRisk: 1 }).value).toBeNull();
  });

  test("the strategy's declared risk outranks the profile and names the strategy", () => {
    const r = resolveRisk({
      override: null,
      strategyRisk: 0.75,
      strategyName: "London breakout",
      profileRisk: 2,
    });
    expect(r).toMatchObject({ value: 0.75, source: "strategy" });
    expect(r.explanation).toContain("London breakout");
  });

  test("a strategy that declares no valid risk falls through to the profile", () => {
    for (const strategyRisk of [0, null, undefined, Number.NaN, -1]) {
      const r = resolveRisk({ override: null, strategyRisk, profileRisk: 2 });
      expect(r).toMatchObject({ value: 2, source: "profile" });
    }
  });

  test("with nothing set, the fallback is used and labelled a placeholder", () => {
    const r = resolveRisk({ override: null });
    expect(r).toMatchObject({ value: RISK_FORM_FALLBACK, source: "fallback" });
    expect(r.explanation.toLowerCase()).toContain("placeholder");
  });

  test("a profile that resolves late cannot replace a typed override", () => {
    const before = resolveRisk({ override: "3", profileRisk: null });
    const after = resolveRisk({ override: "3", profileRisk: 0.5 });
    expect(before.value).toBe(3);
    expect(after.value).toBe(3);
  });

  test("switching strategy keeps the override; clearing it restores the precedence", () => {
    const a = resolveRisk({ override: "1.5", strategyRisk: 0.5 });
    const b = resolveRisk({ override: "1.5", strategyRisk: 0.75 });
    expect(a.value).toBe(1.5);
    expect(b.value).toBe(1.5);
    expect(resolveRisk({ override: null, strategyRisk: 0.75 }).value).toBe(0.75);
  });

  test("while the profile is loading, the placeholder says so rather than 'nothing is set'", () => {
    const r = resolveRisk({ override: null, profilePending: true });
    expect(r.source).toBe("fallback");
    expect(r.explanation).toMatch(/loads/);
  });
});
