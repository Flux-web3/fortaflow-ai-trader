/**
 * WHAT THIS IS GUARDING
 *
 * The product requirement is verbatim: the strategy builder reads as English with no raw
 * JSON visible anywhere. That requirement has exactly one failure mode, and it is silent —
 * an operator with no entry in the phrase map renders as `crosses_above`, which still looks
 * like text, still fits the layout, and just quietly shows a trader a database column.
 * Nothing throws and no test fails unless a test asserts on the words themselves.
 *
 * So the cases below are mostly negative: for every member of every union, the string that
 * reaches the screen must not be the token. The maps are `Record<Union, string>`, which
 * makes a *new* operator a compile error, but a compile error is only useful if someone is
 * looking — the exhaustiveness assertions here fail loudly in CI instead.
 *
 * The other thing guarded is agreement. These words used to exist twice, once privately in
 * `LogicTree.tsx` and once as `OPERATOR_LABELS` in `builderVocabulary.ts`, and the copies
 * had drifted on `equals` and `is_true`: the same rule read differently in the editor and
 * in the read-only tree. `builderVocabulary` now re-exports this module, and the test at
 * the bottom asserts that it still does.
 *
 * Imported by relative path, not `@/` — `tsconfig.tests.json` declares no path aliases on
 * purpose, because Bun resolves aliases from the root config rather than the one tsc was
 * pointed at, so an alias here would typecheck and then fail at runtime.
 */
import { describe, expect, test } from "bun:test";
import {
  ACTION_KIND_LABELS,
  JOIN_LABELS,
  OPERATOR_PHRASES,
  phraseActionKind,
  phraseCondition,
  phraseConditionGroup,
  phraseJoin,
  phraseOperator,
} from "../../../src/lib/strategy/ruleLanguage";
import { OPERATOR_LABELS } from "../../../src/lib/strategy/builderVocabulary";
import type { ConditionOperator } from "../../../src/lib/types";

/**
 * Every member of `ConditionOperator`, written out rather than derived from the map under
 * test. A test that reads its own subject's keys cannot detect a missing key — it would
 * iterate whatever happens to be there and pass. This list is the independent copy, and
 * adding an operator to the union without adding it here fails the count assertion below.
 */
const ALL_OPERATORS: ConditionOperator[] = [
  "equals",
  "above",
  "below",
  "crosses_above",
  "crosses_below",
  "breaks",
  "sweeps",
  "within",
  "is_true",
];

const ALL_JOINS = ["IF", "AND", "OR"] as const;
const ALL_ACTION_KINDS = ["entry", "exit", "stop", "target", "size"] as const;

describe("operator phrasing", () => {
  test("covers every operator in the union, with nothing extra", () => {
    expect(Object.keys(OPERATOR_PHRASES).sort()).toEqual([...ALL_OPERATORS].sort());
  });

  test("no operator reaches the screen as its wire token", () => {
    for (const operator of ALL_OPERATORS) {
      const phrase = phraseOperator(operator);
      expect(phrase.length).toBeGreaterThan(0);
      // The underscore is the whole tell, and deliberately the only rule here. "breaks"
      // and "sweeps" are legitimately the same word either way, so this asserts on the
      // separator rather than demanding the phrase differ from the token.
      //
      // There is deliberately no "an underscored key must produce multiple words" rule
      // either. That held only by coincidence, for the two crossings: `is_true` reads best
      // as the single word "shows", and one word leaks nothing. Word count is not the leak.
      expect(phrase).not.toContain("_");
    }
  });

  test("comparatives are sentences, not fragments", () => {
    // "RSI(14) above 55" is a schema row read aloud. The copula is what makes it prose,
    // and it belongs in the phrase rather than in each caller's JSX.
    expect(phraseOperator("above")).toBe("is above");
    expect(phraseOperator("below")).toBe("is below");
    expect(phraseOperator("within")).toBe("is within");
    expect(phraseOperator("equals")).toBe("is");
  });

  test("crossings read the way a trader says them", () => {
    expect(phraseOperator("crosses_above")).toBe("crosses above");
    expect(phraseOperator("crosses_below")).toBe("crosses below");
  });

  test("is_true becomes a verb, because its value names the event", () => {
    // "Structure is true opposing structure break" is three words of glue and no grammar.
    expect(phraseOperator("is_true")).toBe("shows");
    expect(phraseOperator("is_true")).not.toContain("true");
  });

  test("an operator this build has never heard of still loses its underscores", () => {
    // Reachable in production: conditions arrive from the AI parser and from stored
    // `strategy_versions.definition` JSON, neither of which TypeScript checked. The union
    // type is no protection at that boundary, so the cast here models the real input.
    const unknown = "gaps_above" as ConditionOperator;
    expect(phraseOperator(unknown)).toBe("gaps above");
    expect(phraseOperator(unknown)).not.toContain("_");
  });
});

describe("join phrasing", () => {
  test("covers every join, with nothing extra", () => {
    expect(Object.keys(JOIN_LABELS).sort()).toEqual([...ALL_JOINS].sort());
  });

  test("IF is spoken as When", () => {
    // "IF" is the storage keyword; "When" is what starts the sentence a trader reads.
    expect(phraseJoin("IF")).toBe("When");
    expect(phraseJoin("AND")).toBe("And");
    expect(phraseJoin("OR")).toBe("Or");
  });

  test("labels are sentence case, so they compose into prose", () => {
    // Returning "WHEN" would be unusable mid-sentence and force a .toLowerCase() at some
    // call site. Upper-casing is CSS's job (`label-caps`), not the vocabulary's.
    for (const join of ALL_JOINS) {
      const label = phraseJoin(join);
      expect(label).not.toBe(label.toUpperCase());
    }
  });

  test("an unrecognised join still renders as a word", () => {
    expect(phraseJoin("AND_NOT" as (typeof ALL_JOINS)[number])).toBe("AND NOT");
  });
});

describe("action kind phrasing", () => {
  test("covers every action kind, with nothing extra", () => {
    expect(Object.keys(ACTION_KIND_LABELS).sort()).toEqual([...ALL_ACTION_KINDS].sort());
  });

  test("no action kind reaches the screen as its token", () => {
    // The Actions list used to say "SIZE" and "STOP" at a trader.
    for (const kind of ALL_ACTION_KINDS) {
      expect(phraseActionKind(kind).length).toBeGreaterThan(0);
      expect(phraseActionKind(kind)).not.toContain("_");
    }
    expect(phraseActionKind("stop")).toBe("Stop loss");
    expect(phraseActionKind("size")).toBe("Position size");
  });

  test("an unrecognised action kind still renders as a word", () => {
    expect(phraseActionKind("scale_out" as (typeof ALL_ACTION_KINDS)[number])).toBe("scale out");
  });
});

describe("whole clauses", () => {
  test("a condition reads as one sentence", () => {
    expect(phraseCondition({ subject: "RSI(14)", operator: "above", value: "50" })).toBe(
      "RSI(14) is above 50",
    );
    expect(
      phraseCondition({ subject: "EMA(20)", operator: "crosses_above", value: "EMA(50)" }),
    ).toBe("EMA(20) crosses above EMA(50)");
  });

  test("an empty value does not leave a double space", () => {
    // `is_true` rows can carry the event in the subject and nothing on the right.
    expect(phraseCondition({ subject: "Structure", operator: "is_true", value: "" })).toBe(
      "Structure shows",
    );
  });

  test("a group reads as the sentence the brief specifies", () => {
    // This is the exact string from the product brief, and the reason every mapping above
    // is shaped the way it is.
    const sentence = phraseConditionGroup([
      { subject: "EMA 20", operator: "crosses_above", value: "EMA 50", join: "IF" },
      { subject: "RSI 14", operator: "above", value: "50", join: "AND" },
    ]);
    expect(sentence).toBe("When EMA 20 crosses above EMA 50 and RSI 14 is above 50");
    expect(sentence).not.toContain("_");
  });

  test("joins after the first are lower-cased as conjunctions", () => {
    expect(
      phraseConditionGroup([
        { subject: "Price", operator: "above", value: "VWAP", join: "IF" },
        { subject: "Session", operator: "equals", value: "London", join: "OR" },
      ]),
    ).toBe("When Price is above VWAP or Session is London");
  });

  test("a first row stored as AND is reported faithfully, not tidied to When", () => {
    // If the data says AND, that is what the group is; silently rewriting it would hide a
    // malformed rule rather than surface it.
    expect(
      phraseConditionGroup([{ subject: "Price", operator: "above", value: "VWAP", join: "AND" }]),
    ).toBe("And Price is above VWAP");
  });

  test("an empty group is an empty string, not the word When", () => {
    expect(phraseConditionGroup([])).toBe("");
  });
});

describe("one owner for the vocabulary", () => {
  test("builderVocabulary's OPERATOR_LABELS is this module's map, not a copy", () => {
    // Identity, not deep equality: two objects that happen to agree today are exactly the
    // situation that produced the drift on `equals` and `is_true`. This asserts they are
    // the same object, so they cannot diverge without deleting the re-export.
    expect(OPERATOR_LABELS).toBe(OPERATOR_PHRASES);
  });
});
