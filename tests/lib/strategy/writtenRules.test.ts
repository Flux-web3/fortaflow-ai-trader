/**
 * WHAT THIS IS GUARDING
 *
 * A rule the trader typed as a sentence — "wait for the London open to settle before
 * entering" — is a first-class rule now: it is stored, it is phrased back verbatim, and it
 * goes through the backtest compiler like any other. The last of those three is where the
 * product promise lives and where it can break silently.
 *
 * `compileRules` never throws. It files what it cannot compute under `skipped` and returns
 * the rest, and the results screen reports the skipped list as "rules that were not
 * applied". Two failures are therefore invisible without assertions on the actual strings:
 *
 *   - a written rule that never reaches `skipped` at all, which means the backtest ran a
 *     strategy missing one of its rules and said nothing;
 *   - a written rule that reaches `skipped` under a label assembled from its empty triple,
 *     which lists a blank line the trader cannot match to anything on their screen.
 *
 * Both leave a green build and a plausible-looking win rate. Hence this file.
 *
 * Imported by relative path, not `@/` — `tsconfig.tests.json` declares no path aliases on
 * purpose, because Bun resolves aliases from the root config rather than the one tsc was
 * pointed at, so an alias here would typecheck and then fail at runtime.
 */
import { describe, expect, test } from "bun:test";
import { SeriesCache, compileRules, type Bars } from "../../../src/lib/backtest/rules";
import { detectAmbiguity } from "../../../src/lib/strategy/ambiguity";
import { sameConditions } from "../../../src/lib/strategy/conditionEquality";
import { phraseCondition, phraseConditionGroup } from "../../../src/lib/strategy/ruleLanguage";
import type { StrategyCondition } from "../../../src/lib/types";

/**
 * A trending series, long enough for every indicator this engine builds to have warmed up.
 *
 * The content does not matter to any assertion here — nothing below tests whether a rule
 * fired, only whether the compiler accepted or declined it and what it said. What matters
 * is that the bars are real enough that a *built* rule compiles, so that a test asserting a
 * written rule was skipped is not passing because everything was skipped.
 */
function trendingBars(count = 300): Bars {
  const time: number[] = [];
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];
  let price = 1.1;
  for (let i = 0; i < count; i += 1) {
    price += Math.sin(i / 9) * 0.0006 + 0.00012;
    time.push(Date.UTC(2024, 0, 2, 8) + i * 3_600_000);
    open.push(price - 0.0003);
    high.push(price + 0.0008);
    low.push(price - 0.0008);
    close.push(price);
    volume.push(1_000 + (i % 17) * 25);
  }
  return { time, open, high, low, close, volume };
}

/**
 * A rule as a sentence, with no measurable reading attached — the new shape.
 *
 * The id is fixed rather than derived from the text, so that two spellings of the same rule
 * differ only in the field under test. Deriving it would make the whitespace comparison
 * below pass or fail on the id instead of on the wording, which is not what it is asking.
 */
function written(
  text: string,
  join: StrategyCondition["join"] = "IF",
  id = "written-1",
): StrategyCondition {
  return {
    id,
    category: "confirmation",
    subject: "",
    operator: "is_true",
    value: "",
    join,
    text,
  };
}

/** An ordinary built rule, for the "and the rest still ran" half of every assertion. */
function built(join: StrategyCondition["join"] = "IF"): StrategyCondition {
  return {
    id: "built-ema",
    category: "indicator",
    subject: "EMA(20)",
    operator: "crosses_above",
    value: "EMA(50)",
    join,
  };
}

describe("phrasing a written rule", () => {
  test("returns the trader's sentence rather than the triple around it", () => {
    expect(phraseCondition(written("wait for the London open to settle"))).toBe(
      "wait for the London open to settle",
    );
  });

  test("keeps the sentence even when a measurable reading is attached", () => {
    // The sentence is the rule; the triple is one testable part of it. Printing the triple
    // here would quietly replace what the trader said with what the engine understood.
    const hybrid: StrategyCondition = { ...built(), text: "only in the London session" };
    expect(phraseCondition(hybrid)).toBe("only in the London session");
  });

  test("falls back to the triple when the text was cleared", () => {
    // An emptied box is a row with no prose. Returning "" would print nothing at all where
    // a rule should be, which is worse than showing whatever structure survives.
    expect(phraseCondition({ ...built(), text: "   " })).toBe("EMA(20) crosses above EMA(50)");
  });

  test("trims, so a textarea newline does not become a space mid-sentence", () => {
    expect(phraseCondition(written("no trades before 9am\n"))).toBe("no trades before 9am");
  });

  test("reads inside a group alongside built rules", () => {
    expect(
      phraseConditionGroup([built("IF"), written("and only after the news is out", "AND")]),
    ).toBe("When EMA(20) crosses above EMA(50) and and only after the news is out");
  });
});

describe("compiling a written rule", () => {
  test("is skipped, under the trader's own wording, and the other rules still run", () => {
    const cache = new SeriesCache(trendingBars());
    const compiled = compileRules(
      [built("IF"), written("no trades around red news", "AND")],
      cache,
    );

    // The built rule survived: this test can tell "declined the sentence" from "declined
    // everything".
    expect(compiled.groups.flat()).toHaveLength(1);

    expect(compiled.skipped).toHaveLength(1);
    const skipped = compiled.skipped[0];
    expect(skipped?.label).toBe("no trades around red news");
    // The reason has to say it was not tested and why, in words a trader can act on.
    expect(skipped?.reason).toContain("no trades around red news");
    expect(skipped?.reason).toContain("not tested");
  });

  test("runs, and is not skipped, once a measurable reading is attached to it", () => {
    // The escape hatch. A written row carrying a complete triple is asserting that the
    // triple is the testable reading of the sentence, and refusing it would throw away a
    // test the engine can genuinely perform.
    const cache = new SeriesCache(trendingBars());
    const hybrid: StrategyCondition = { ...built(), text: "momentum has to turn up first" };
    const compiled = compileRules([hybrid], cache);
    expect(compiled.skipped).toHaveLength(0);
    expect(compiled.groups.flat()).toHaveLength(1);
  });

  test("an empty written row is reported as empty, not as an unreadable value", () => {
    const cache = new SeriesCache(trendingBars());
    const compiled = compileRules([written("")], cache);
    expect(compiled.skipped[0]?.label).toBe("Empty rule");
    expect(compiled.skipped[0]?.reason).toContain("blank");
  });

  test("a group of only written rules is dropped rather than left vacuously true", () => {
    // An empty AND-group signals on every bar. This is the existing guarantee in
    // `compileRules`; the assertion is here because written rules make empty groups far
    // more likely than they were when every rule was a triple.
    const cache = new SeriesCache(trendingBars());
    const compiled = compileRules([written("trade only when I feel sharp")], cache);
    expect(compiled.groups).toHaveLength(0);
  });
});

describe("comparing written rules", () => {
  test("trailing whitespace is not an unsaved edit", () => {
    // Enter is a legitimate keystroke in a textarea and leaves a newline nobody can see.
    // Treating it as a difference lights Save with nothing to save and writes a version
    // whose definition matches its predecessor.
    expect(sameConditions([written("London open\n")], [written("London open")])).toBe(true);
  });

  test("a blank text and no text at all are the same rule", () => {
    const blank: StrategyCondition = { ...built(), text: "" };
    expect(sameConditions([blank], [built()])).toBe(true);
  });

  test("but a genuinely different sentence still counts as an edit", () => {
    expect(sameConditions([written("London open")], [written("New York open")])).toBe(false);
  });
});

describe("a written rule in the ambiguity report", () => {
  test("is reported once, as a rule, not twice with the description scan", () => {
    // `detectAmbiguity` reports rules the engine rejected and then separately scans the
    // description for terms no rule covers. A written rule can match both — it lands in
    // `skipped` *and* its vocabulary appears in the text — and the de-dup guard between
    // them is containment, which only holds if it is checked in both directions: the rule
    // is "I only take these at order blocks", the matched term is "order block", and
    // neither string contains the other.
    const report = detectAmbiguity({
      description: "I only take these at order blocks on EUR/USD.",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      entryConditions: [built("IF"), written("I only take these at order blocks", "AND")],
      exitConditions: [],
    });

    const orderBlockFindings = report.findings.filter((finding) =>
      finding.subject.toLowerCase().includes("order block"),
    );
    expect(orderBlockFindings).toHaveLength(1);
    // And the one that survives is the rule-level one: it carries the id of the row, so the
    // panel can point at it, and its reason is the engine's own words.
    expect(orderBlockFindings[0]?.kind).toBe("untestable-rule");
    expect(orderBlockFindings[0]?.conditionId).toBeDefined();
  });

  test("an unrelated word inside a written rule does not cancel a finding", () => {
    // The de-dup guard compares the description's matched term against each rejected rule's
    // label, and a label is now a whole sentence. Raw substring containment made that a
    // coincidence away from silence: "ob" is inside "problem", so this rule would have
    // suppressed the order-block finding entirely and the trader would never be asked about
    // the one term in their strategy the engine cannot read.
    const report = detectAmbiguity({
      description: "I enter at the OB on EUR/USD.",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      entryConditions: [built("IF"), written("skip it if the spread is a problem", "AND")],
      exitConditions: [],
    });

    expect(report.findings.some((finding) => finding.subject.toLowerCase() === "ob")).toBe(true);
  });

  test("a short written rule does not swallow a longer, different term", () => {
    // The reverse containment direction exists for when the rule's wording is the more
    // specific string. Ungated, it ran the other way too: a rule saying "moving average"
    // contains-matches the description's "moving average convergence divergence" and
    // suppressed the MACD finding — two distinct gaps, one silently dropped.
    const report = detectAmbiguity({
      description: "Enter when moving average convergence divergence turns up on EUR/USD.",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      entryConditions: [built("IF"), written("moving average", "AND")],
      exitConditions: [],
    });

    expect(
      report.findings.some((finding) =>
        finding.subject.toLowerCase().includes("convergence divergence"),
      ),
    ).toBe(true);
  });

  test("a stop stated as an invalidation clears the warning from a rule too", () => {
    // The description was tested against the whole stop vocabulary and the rules against
    // only the word "stop", so the same sentence cleared the warning or did not depending on
    // which box the trader typed it into.
    const report = detectAmbiguity({
      description: "Long EUR/USD when EMA 20 crosses above EMA 50.",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      entryConditions: [built()],
      exitConditions: [written("invalidation is a close under the last swing low")],
    });
    expect(report.findings.some((finding) => finding.kind === "no-stop")).toBe(false);
  });

  test("a stop written as a sentence counts as a stated stop", () => {
    // `conditionText` feeds the "nothing says where the idea is wrong" check, which reads
    // the rules for the word rather than only the description. Before it read `text`, a
    // trader whose stop lived in a written rule was told they had not stated one while that
    // rule sat on screen in their own wording — the description here deliberately never
    // says it, so this passes only because the rule is being read.
    const report = detectAmbiguity({
      description: "Long EUR/USD when EMA 20 crosses above EMA 50.",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      entryConditions: [built()],
      exitConditions: [written("my stop goes under the last swing low")],
    });
    expect(report.findings.some((finding) => finding.kind === "no-stop")).toBe(false);
  });
});
