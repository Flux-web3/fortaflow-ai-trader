/**
 * Rule equality survives a round trip through the database.
 *
 * WHY THESE TESTS EXIST — a real defect, found in review, not a hypothetical
 * The strategy edit screen compared the draft rules against the rules on file to decide
 * whether there was anything to save. It compared them with `JSON.stringify`, which is
 * key-order sensitive, and the two sides get their key order from different places: rules on
 * file come out of a `jsonb` column, which Postgres canonicalises to `{id, join, note, value,
 * subject, category, operator}` (key length, then bytewise), while rules from the visual
 * builder come out in `buildCondition`'s literal order, `{id, category, subject, operator,
 * value, join}`. Identical rules, different text.
 *
 * The user-visible symptom was small and corrosive: edit a rule, change it back, and the page
 * still believed there was an outstanding change. Save stayed enabled, and taking it appended a
 * version whose definition matched its predecessor exactly — noise in the one history a trader
 * has to explain why two backtests of "the same" strategy disagree.
 *
 * The first test below is the regression itself, and it asserts the old comparison's verdict
 * as well as the new one. That is deliberate: without it, a later refactor could quietly
 * reintroduce `JSON.stringify` and this file would keep passing, because the fixtures would
 * still be equal under both. Asserting that the naive comparison DISAGREES pins the fixtures
 * to the actual hazard rather than to a pair of objects that happen to match.
 */

import { describe, expect, test } from "bun:test";
import { canonicalJson, sameConditions } from "../../../src/lib/strategy/conditionEquality";
import type { StrategyCondition } from "../../../src/lib/types";

/**
 * One rule, spelled the way Postgres hands it back out of `jsonb`.
 *
 * Written as an object literal in that exact order on purpose — the point of the test is the
 * order, so building it any other way would test nothing. `satisfies` rather than a type
 * annotation keeps the literal's own key order visible to the reader.
 */
const fromDatabase = {
  id: "c1",
  join: "IF",
  note: "the classic overbought line",
  value: "70",
  subject: "RSI(14)",
  category: "indicator",
  operator: "above",
} satisfies StrategyCondition;

/** The same rule, spelled the way `buildCondition` emits it. */
const fromBuilder = {
  id: "c1",
  category: "indicator",
  subject: "RSI(14)",
  operator: "above",
  value: "70",
  join: "IF",
  note: "the classic overbought line",
} satisfies StrategyCondition;

describe("sameConditions ignores key order", () => {
  test("the naive comparison this replaced really does disagree", () => {
    // Guards the fixtures. If a future edit accidentally aligns their key order, every
    // assertion below still passes while checking nothing — this one fails instead.
    expect(JSON.stringify([fromDatabase])).not.toBe(JSON.stringify([fromBuilder]));
  });

  test("a rule read from the database equals the same rule from the builder", () => {
    expect(sameConditions([fromDatabase], [fromBuilder])).toBe(true);
  });

  test("an omitted optional field equals one present as undefined", () => {
    // `applySelection` in the builder omits `note` rather than nulling it, so a rule that
    // never had a note and one whose note was dropped have to compare equal.
    const omitted: StrategyCondition = { ...fromBuilder };
    delete (omitted as { note?: string }).note;
    const undefinedNote = { ...fromBuilder, note: undefined } as unknown as StrategyCondition;
    expect(sameConditions([omitted], [undefinedNote])).toBe(true);
  });
});

describe("sameConditions still notices real changes", () => {
  test("a changed value is a change", () => {
    expect(sameConditions([fromDatabase], [{ ...fromBuilder, value: "75" }])).toBe(false);
  });

  test("a changed operator is a change", () => {
    expect(sameConditions([fromDatabase], [{ ...fromBuilder, operator: "below" }])).toBe(false);
  });

  test("an added note is a change", () => {
    const noNote: StrategyCondition = { ...fromBuilder };
    delete (noNote as { note?: string }).note;
    expect(sameConditions([noNote], [fromBuilder])).toBe(false);
  });

  test("an added rule is a change", () => {
    const second: StrategyCondition = { ...fromBuilder, id: "c2", join: "AND", value: "60" };
    expect(sameConditions([fromBuilder], [fromBuilder, second])).toBe(false);
  });

  test("reordering the rules is a change", () => {
    // Not incidental. `join` says how a condition relates to the one before it, so the order
    // of the list is part of what the strategy tests.
    const second: StrategyCondition = { ...fromBuilder, id: "c2", join: "AND", value: "60" };
    expect(sameConditions([fromBuilder, second], [second, fromBuilder])).toBe(false);
  });

  test("a field the type has not grown yet is a change when it changes", () => {
    // The reason this sorts keys instead of naming the seven fields of
    // `StrategyCondition`: a field added later must count without anyone remembering to
    // extend the comparison. Cast because the field does not exist on the type today —
    // which is the whole point.
    const widened = { ...fromBuilder, tolerance: "0.5" } as unknown as StrategyCondition;
    expect(sameConditions([fromBuilder], [widened])).toBe(false);
  });

  test("two empty lists are equal", () => {
    expect(sameConditions([], [])).toBe(true);
  });
});

describe("canonicalJson", () => {
  test("it sorts keys at depth, not only at the top level", () => {
    // Conditions are flat today. `actions` and `risk` are stored in jsonb columns too and
    // are not, so the recursion has to hold.
    const a = { outer: { b: 1, a: 2 }, list: [{ y: 3, x: 4 }] };
    const b = { list: [{ x: 4, y: 3 }], outer: { a: 2, b: 1 } };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  test("it does not confuse an array with an object", () => {
    // A cheap way to get this wrong is to treat arrays as objects, since `typeof []` is
    // "object" — that would sort "0", "1", "2" as strings and make `[10, 2]` compare equal
    // to `[2, 10]` at ten or more elements.
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson({ 0: 1, 1: 2 }));
  });

  test("it distinguishes null from a missing key", () => {
    expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  });

  test("it keeps array order", () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});
