/** Staged model ↔ spec mapping and the deterministic top-down text reader (AC-002.25). */
import { describe, expect, test } from "bun:test";
import {
  compileSpec,
  emptyStaged,
  openQuestions,
  readTopDown,
  specFromStaged,
  stagedFromSpec,
  validateSpec,
  type StagedModel,
} from "../../../../src/lib/strategy/spec";

function complete(): StagedModel {
  const m = emptyStaged("H1", "M5");
  m.name = "EURUSD top-down";
  m.instrument = "EURUSD";
  m.direction = "long";
  m.setup.rules.leaves.push({ kind: "pattern", pattern: "bullish engulfing" });
  m.setup.confirmation = { mode: "on-close" };
  m.confluence = {
    none: false,
    mode: "all",
    minCount: null,
    ordered: true,
    items: [
      {
        id: "c1",
        label: "M15 higher low",
        timeframe: "M15",
        rules: { join: "all", leaves: [{ kind: "pattern", pattern: "higher low" }] },
      },
      {
        id: "c2",
        label: "M15 RSI above 50",
        timeframe: "M15",
        rules: {
          join: "all",
          leaves: [
            {
              kind: "rule",
              selection: {
                indicatorId: "rsi",
                params: { period: 14 },
                operator: "above",
                valueId: "level",
                valueParams: { level: 50 },
              },
            },
          ],
        },
      },
    ],
  };
  m.entry.rules = {
    join: "any",
    leaves: [
      { kind: "pattern", pattern: "bullish candle" },
      { kind: "pattern", pattern: "hammer" },
    ],
  };
  m.invalidation = { none: false, price: "close", rule: null };
  m.expiry = { kind: "bars", timeframe: "H1", bars: 4 };
  m.risk.stop = { kind: "pips", pips: 15 };
  m.risk.target = { kind: "r", multiple: 2 };
  return m;
}

describe("staged model ↔ spec", () => {
  test("a complete model is a valid staged spec with one context per higher timeframe", () => {
    const spec = specFromStaged(complete());
    expect(spec.contexts.map((c) => [c.id, c.timeframe, c.role])).toEqual([
      ["exec", "M5", "execution"],
      ["tf-h1", "H1", "signal"],
      ["tf-m15", "M15", "confirmation"],
    ]);
    expect(validateSpec(spec).status).toBe("validated");
    const def = compileSpec(spec).definition!;
    expect(def.timeframe).toBe("M5");
    expect(def.workflow!.entry.conditions.map((c) => c.join)).toEqual(["IF", "OR"]);
    expect(def.workflow!.confluence).toMatchObject({ ordered: true, mode: "all" });
  });

  test("spec → model → spec is the identity", () => {
    const spec = specFromStaged(complete());
    const back = stagedFromSpec(spec)!;
    expect(specFromStaged(back)).toEqual(spec);
  });

  test("logic the staged editor cannot show is refused, not flattened", () => {
    const spec = specFromStaged(complete());
    spec.workflow!.setup.condition = {
      kind: "not",
      id: "n",
      child: { kind: "pattern", id: "p", pattern: "inside bar", context: "tf-h1" },
    };
    expect(stagedFromSpec(spec)).toBeNull();
  });

  test("questions answered by a field drop out; concept questions stay", () => {
    const m = emptyStaged();
    m.questions = [
      { path: "workflow.expiry", question: "How long…?" },
      { path: "workflow.setup", question: "What do you mean by a demand area?" },
    ];
    expect(openQuestions(m)).toHaveLength(2);
    m.expiry = { kind: "bars", timeframe: "H1", bars: 3 };
    expect(openQuestions(m).map((q) => q.path)).toEqual(["workflow.setup"]);
  });
});

describe("top-down text reader (deterministic, not a model)", () => {
  const EURUSD =
    "On EURUSD, I look at the H1 chart for bullish market structure and price pulling back into a demand area. " +
    "Then I go to M15 and wait for a structure shift and a retest. Then I enter on M5.";

  test("the EURUSD H1 → M15 → M5 example asks about every undefined concept and the missing M5 trigger", () => {
    const r = readTopDown(EURUSD);
    expect(r.model.instrument).toBe("EURUSD");
    expect(r.model.direction).toBe("long");
    expect(r.model.setup.timeframe).toBe("H1");
    expect(r.model.entry.timeframe).toBe("M5");
    const qs = r.questions.map((q) => q.question).join("\n");
    expect(qs).toMatch(/"bullish market structure" on H1/);
    expect(qs).toMatch(/"demand area" on H1/);
    expect(qs).toMatch(/"structure shift" on M15/);
    expect(qs).toMatch(/"retest" on M15/);
    expect(qs).toMatch(/What exactly triggers the entry on M5\?/);
    expect(qs).toMatch(/What invalidates the setup/);
    expect(qs).toMatch(/How long does a confirmed setup stay valid/);
    // Nothing was invented: no rule exists for any stage.
    expect(r.model.setup.rules.leaves).toEqual([]);
    expect(r.model.confluence.items).toEqual([]);
    expect(r.model.entry.rules.leaves).toEqual([]);
    expect(validateSpec(specFromStaged(r.model, "natural-language")).status).toBe(
      "needs-clarification",
    );
  });

  test("executable patterns named in the text become stage rules", () => {
    const r = readTopDown(
      "GBPUSD: a bullish engulfing on the 4h, then a higher low on M15, then a hammer on M5 to buy.",
    );
    expect(r.model.setup).toMatchObject({
      timeframe: "H4",
      rules: { leaves: [{ kind: "pattern", pattern: "bullish engulfing" }] },
    });
    expect(r.model.confluence.items.map((i) => [i.timeframe, i.rules.leaves[0]])).toEqual([
      ["M15", { kind: "pattern", pattern: "higher low" }],
    ]);
    expect(r.model.entry.rules.leaves).toEqual([{ kind: "pattern", pattern: "hammer" }]);
    expect(r.questions.some((q) => q.path === "workflow.entry")).toBe(false);
  });

  test("without a pair or two timeframes it asks instead of assuming", () => {
    const r = readTopDown("wait for an inside bar and then enter");
    expect(r.questions.map((q) => q.path)).toEqual(
      expect.arrayContaining(["instruments", "direction", "workflow.setup"]),
    );
  });

  test("the reader is deterministic", () => {
    expect(JSON.stringify(readTopDown(EURUSD))).toBe(JSON.stringify(readTopDown(EURUSD)));
  });
});
