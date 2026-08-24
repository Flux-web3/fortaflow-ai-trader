/**
 * `src/lib/strategy/ambiguity.ts` — the panel that tells a trader which parts of what
 * they wrote are actually being tested.
 *
 * WHY THIS NEEDS TESTS
 * The failure this module exists to prevent is a silent one. The parser keeps the
 * clauses it recognises and drops the rest, so the draft on screen reads like a
 * faithful transcription of the strategy, and the backtest then reports a win rate for
 * two-thirds of it under the name of the whole thing. Every assertion below is
 * therefore about what a trader is *told*, and the ways that can go wrong are all
 * quiet ones: a finding with no question, a phantom order block from an unbounded
 * match, one gap counted twice so the score drops for something the trader can only
 * fix once.
 *
 * Two properties are load-bearing beyond any single case. `probeBars` must be
 * deterministic, because the verdict on a rule is a yes/no derived from compiling it
 * against those bars and a varying generator would make the answer vary between
 * renders. And every finding must carry a question ending in a question mark, because
 * the panel renders it straight to the trader and a finding without one is a dead end
 * on screen.
 *
 * The descriptions are written the way traders write — run-on, ICT vocabulary, chart
 * named in passing — rather than as tidy specimens, because the point is what happens
 * to real prose.
 */

import { describe, expect, test } from "bun:test";

import {
  type AmbiguityKind,
  type AmbiguityReport,
  clarityLabel,
  detectAmbiguity,
  probeBars,
  type StrategySketch,
} from "../../../src/lib/strategy/ambiguity.ts";
import type { StrategyCondition } from "../../../src/lib/types/index.ts";

/** A condition, positionally, so a fixture reads like the row the builder UI shows. */
function cond(
  id: string,
  category: StrategyCondition["category"],
  subject: string,
  operator: StrategyCondition["operator"],
  value: string,
  join: StrategyCondition["join"],
): StrategyCondition {
  return { id, category, subject, operator, value, join };
}

const closeAbovePdh = cond("e1", "price", "close", "above", "previous day high", "IF");
const closeBelowPdl = cond("x1", "price", "close", "below", "previous day low", "IF");

/** The description that, with the defaults below, reports nothing. */
const CLEAN =
  "Long cable when the close is above the previous day high on the hourly. Stop at the low.";

/**
 * A sketch that reports nothing, with one field overridden.
 *
 * Starting from a silent sketch keeps each table row about one thing: a row that varies
 * only the description cannot pick up a finding from a condition it never touched.
 */
function sketch(overrides: Partial<StrategySketch> = {}): StrategySketch {
  return {
    description: overrides.description ?? CLEAN,
    instruments: overrides.instruments ?? ["GBP/USD"],
    timeframe: overrides.timeframe ?? "H1",
    entryConditions: overrides.entryConditions ?? [closeAbovePdh],
    exitConditions: overrides.exitConditions ?? [closeBelowPdl],
  };
}

/** Findings of one kind. Asserting on `.length` beats indexing a possibly-empty list. */
const of = (report: AmbiguityReport, kind: AmbiguityKind) =>
  report.findings.filter((f) => f.kind === kind);

/** The subjects reported for a kind — the words the panel quotes back to the trader. */
const subjectsOf = (report: AmbiguityReport, kind: AmbiguityKind) =>
  of(report, kind).map((f) => f.subject);

/** Every kind present, for asserting a kind is absent rather than merely uncommon. */
const kindsOf = (report: AmbiguityReport) => report.findings.map((f) => f.kind);

/** Stated the way the engine reads it: named chart, measurable clauses, exit and stop. */
const clearSketch: StrategySketch = {
  description:
    "On the H1 EUR/USD chart, go long when RSI(14) is below 30 and close is above EMA(200). " +
    "Stop below the previous day low, take profit at 3R.",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  entryConditions: [
    cond("e1", "indicator", "RSI(14)", "below", "30", "IF"),
    cond("e2", "price", "close", "above", "EMA(200)", "AND"),
  ],
  exitConditions: [cond("x1", "price", "close", "below", "previous day low", "IF")],
};

/**
 * The same idea as an ICT-schooled trader writes it: two conditions the parser built
 * out of vocabulary the engine has no definition for, and nothing it can measure.
 */
const vagueSketch: StrategySketch = {
  description:
    "I wait for a market structure shift on the higher timeframe, then enter from the " +
    "order block with strong momentum and cut losses early.",
  instruments: ["EUR/USD"],
  timeframe: "M15",
  entryConditions: [
    cond("e1", "structure", "market structure shift", "is_true", "", "IF"),
    cond("e2", "structure", "order block", "is_true", "", "AND"),
  ],
  exitConditions: [],
};

/** Words that name three rules, one condition that implements one of them. */
const droppedSketch: StrategySketch = {
  description:
    "Buy when price breaks the previous day high with volume above average, RSI " +
    "confirming, on the 4 hour gold chart.",
  instruments: ["XAU/USD"],
  timeframe: "H4",
  entryConditions: [closeAbovePdh],
  exitConditions: [],
};

describe("detectAmbiguity — a strategy the engine can test end to end", () => {
  test("stays silent when every clause the trader wrote became a compiled rule", () => {
    // The one case that must report nothing. A panel that finds fault with a fully
    // specified strategy is a panel traders learn to close, and then it is not there
    // for the strategy that genuinely is two-thirds untested.
    const report = detectAmbiguity(clearSketch);
    expect(report.findings).toHaveLength(0);
    expect(report.testableRules).toBe(3);
    expect(report.statedRules).toBe(3);
    expect(report.clarityScore).toBe(100);
    expect(report.backtestable).toBe(true);
  });

  test("scores on what is tested, not on what the trader left out", () => {
    // Absences must stay out of the denominator. If "you did not name a timeframe"
    // scored a strategy down, two strategies whose rules test identically would carry
    // different numbers on the strength of prose neither of them contained — and a
    // trader chasing the percentage would write filler rather than rules.
    const report = detectAmbiguity(
      sketch({
        description: "Go long when the previous bar is exceeded, stop at the prior swing.",
      }),
    );
    expect(report.clarityScore).toBe(100);
    expect(report.findings.length).toBeGreaterThan(0);
  });
});

describe("detectAmbiguity — rules the engine compiled and rejected", () => {
  test("refuses to call a strategy backtestable when no entry rule survived compiling", () => {
    // Both entry conditions exist in the draft, so anything that counted rows would
    // call this ready to test. None of them compiled, and a backtest here takes either
    // every bar or none.
    const report = detectAmbiguity(vagueSketch);
    expect(report.backtestable).toBe(false);
    expect(report.testableRules).toBe(0);
    expect(report.statedRules).toBe(2);
    expect(report.clarityScore).toBe(0);
  });

  test("blocks on one thing only — no entry — so a half-tested strategy still runs", () => {
    // Severity is the line between guiding a trader and refusing them. A missing stop
    // or an unmeasurable filter makes the result looser than how they trade, which is
    // worth saying and not worth blocking on. If a second kind ever starts blocking,
    // the builder stops letting anyone test a partly specified idea at all.
    const blocking = detectAmbiguity(vagueSketch).findings.filter((f) => f.severity === "blocking");
    expect(blocking).toHaveLength(1);
    expect(blocking[0]?.kind).toBe("no-entry");
    expect(blocking[0]?.subject).toBe("No testable entry rule");
  });

  test("tags each rejected rule with its condition id, so the panel can point at a row", () => {
    // Without the id the finding is a sentence floating beside a list of conditions and
    // the trader has to work out for themselves which row it is about.
    const rejected = of(detectAmbiguity(vagueSketch), "untestable-rule");
    expect(rejected).toHaveLength(2);
    expect(rejected.map((f) => f.conditionId).sort()).toEqual(["e1", "e2"]);
    expect(rejected.map((f) => f.subject).sort()).toEqual([
      "market structure shift is true",
      "order block is true",
    ]);
  });

  test("reports a term the engine already rejected as a rule once, not twice", () => {
    // The dedupe worth locking down hardest. "Order block" is both a condition the
    // engine refused and a phrase in the description, and the two findings are one
    // gap. Saying it twice would put the same problem on screen twice and count it
    // twice in the clarity denominator, scoring the strategy down for something the
    // trader can only fix once. The rule-level finding wins because it carries the
    // condition id and the engine's own reason instead of this module's guess at it.
    const report = detectAmbiguity(vagueSketch);
    const terms = subjectsOf(report, "unmeasurable-term");
    expect(terms).not.toContain("order block");
    expect(terms).not.toContain("market structure shift");
    // A term that named no rejected rule is still reported, so this is a dedupe and not
    // the whole term pass having quietly switched itself off.
    expect(terms).toContain("higher timeframe");
  });
});

describe("detectAmbiguity — words that named a rule no condition implements", () => {
  test("names each rule the prose describes and the conditions do not", () => {
    // The class of gap the engine cannot see at all: these clauses reached it as
    // nothing, so nothing failed to compile and only the trader's own words show that
    // a break, an RSI filter and a volume filter were meant to be there.
    //
    // "RSI" keeps its capitals because the subject is quoted from the description, not
    // from the vocabulary table this module matches against. The panel prints it back
    // inside the question, and a trader who wrote "RSI confirming" being asked about
    // "rsi" is being shown the app's internals rather than their own sentence.
    const report = detectAmbiguity(droppedSketch);
    expect(subjectsOf(report, "dropped-phrase").sort()).toEqual(["RSI", "breaks", "volume"]);
    expect(report.testableRules).toBe(1);
  });

  test("leaves 'volume above average' alone, because average is a level it can locate", () => {
    // A comparison with no digit in it is not automatically missing its threshold. If
    // it were, half of every well-written strategy would be flagged — "above the
    // previous day high" has no number either — and the panel would be noise.
    expect(kindsOf(detectAmbiguity(droppedSketch))).not.toContain("missing-threshold");
  });

  test("reports MACD when the prose names it and no condition reads it", () => {
    const report = detectAmbiguity(
      sketch({
        description: "Long cable on the hourly when MACD crosses up. Stop at the low.",
      }),
    );
    const dropped = of(report, "dropped-phrase");
    expect(dropped.map((f) => f.subject)).toContain("MACD");
    expect(dropped.find((f) => f.subject === "MACD")?.question).toBe(
      "MACD compared against what — its signal line, its histogram, or zero?",
    );
  });

  test("says nothing about MACD once a condition actually reads it", () => {
    // The whole point of the vocabulary entry is that it goes quiet when the rule is
    // there. `SeriesCache` resolves "MACD" against "signal", so this is a real rule.
    const report = detectAmbiguity(
      sketch({
        description: "Long cable on the hourly when MACD crosses its signal. Stop at the low.",
        entryConditions: [cond("e1", "indicator", "MACD", "crosses_above", "signal", "IF")],
      }),
    );
    expect(subjectsOf(report, "dropped-phrase")).not.toContain("MACD");
  });

  test("spelling MACD out in full does not also raise a moving-average finding", () => {
    // The overlap the table's ordering exists for: "moving average convergence
    // divergence" contains "moving average". One phrase must produce one finding, or
    // the trader is asked twice about a gap they can only close once — and the clarity
    // denominator counts it twice.
    const report = detectAmbiguity(
      sketch({
        description:
          "Long cable on the hourly when moving average convergence divergence turns up. " +
          "Stop at the low.",
      }),
    );
    const subjects = subjectsOf(report, "dropped-phrase");
    expect(subjects).toEqual(["moving average convergence divergence"]);
  });

  test("reports Bollinger Bands under either spelling", () => {
    for (const phrase of ["Bollinger Bands", "the bollinger band", "BB"]) {
      const report = detectAmbiguity(
        sketch({
          description: `Long cable on the hourly when price closes outside ${phrase}. Stop at the low.`,
        }),
      );
      expect(of(report, "dropped-phrase").length).toBeGreaterThan(0);
    }
  });

  test("says nothing about Bollinger once a rule reads a band, in either spelling", () => {
    for (const [description, value] of [
      ["price closes above the bollinger band", "bollinger upper"],
      ["price closes above the bollinger band", "BB upper"],
    ]) {
      const report = detectAmbiguity(
        sketch({
          description: `Long cable on the hourly when ${description}. Stop at the low.`,
          entryConditions: [cond("e1", "indicator", "Price", "above", value!, "IF")],
        }),
      );
      const subjects = subjectsOf(report, "dropped-phrase").map((s) => s.toLowerCase());
      expect(subjects.some((s) => s.includes("bollinger"))).toBe(false);
    }
  });

  test("reports a comparison with nothing at all on the other side of it", () => {
    // "Above" with neither a number nor a level behind it cannot be tested twice the
    // same way, and the question has to name which of the two is missing.
    const report = detectAmbiguity(
      sketch({
        description: "Long cable on the hourly when momentum is above and the stop is set.",
      }),
    );
    const missing = of(report, "missing-threshold");
    expect(missing).toHaveLength(1);
    expect(missing[0]?.question).toBe("Above what, exactly?");
  });

  test.each([
    [
      "An obvious setup above the previous day high on the hourly, long cable, stop at the low.",
      false,
    ],
    [
      "Enter at the OB above the previous day high on the hourly, long cable, stop at the low.",
      true,
    ],
  ])("matches 'ob' on word boundaries in %p", (description, expected) => {
    // "ob" is a real abbreviation for order block, and it is also inside "obvious" and
    // "above" — two of the commonest words in a trading description. An unbounded match
    // would fill every strategy in the app with phantom order blocks, which is worse
    // than missing the abbreviation: the trader stops believing the panel.
    const report = detectAmbiguity(sketch({ description }));
    expect(kindsOf(report).includes("unmeasurable-term")).toBe(expected);
  });
});

describe("detectAmbiguity — values the draft filled in for itself", () => {
  test.each([
    [CLEAN, "GBP/USD", false],
    [
      "Buy EUR when the close is above the previous day high on the hourly. Stop at the low.",
      "EUR/USD",
      false,
    ],
    [
      "Buy above the previous day high on the 4 hour gold chart. Stop at the low.",
      "XAU/USD",
      false,
    ],
    ["Go long when the previous bar is exceeded, stop at the prior swing.", "GBP/USD", true],
  ])(
    "reports the instrument as assumed only when the words never named it: %p",
    (description, instrument, expected) => {
      // Every figure a backtest reports comes from whichever market was filled in, so a
      // draft that quietly picked one has to say so. But the recognition has to be
      // generous about how traders spell things — "gold", "cable", or just the base
      // currency — or the warning fires on strategies that did name their market and
      // teaches the trader to ignore it.
      const report = detectAmbiguity(sketch({ description, instruments: [instrument] }));
      expect(kindsOf(report).includes("assumed-instrument")).toBe(expected);
    },
  );

  test.each([
    [CLEAN, "H1" as const, false],
    [
      "Buy above the previous day high on the 4 hour chart, cable. Stop at the low.",
      "H4" as const,
      false,
    ],
    ["Go long when the previous bar is exceeded, stop at the prior swing.", "H1" as const, true],
  ])(
    "reports the timeframe as assumed only when the words never named it: %p",
    (description, timeframe, expected) => {
      // The same rules on another timeframe are a different strategy, so a filled-in
      // chart is a real caveat on the result. "Hourly" and "4 hour" have to count as
      // naming it, because almost nobody writes "H1".
      const report = detectAmbiguity(sketch({ description, timeframe }));
      expect(kindsOf(report).includes("assumed-timeframe")).toBe(expected);
    },
  );

  test("assumes nothing when there is no description to have named it in", () => {
    // A strategy built entirely by clicking rows in the UI never wrote prose. Telling
    // that trader "the description does not name an instrument" is nonsense, and it
    // would appear on every strategy the builder creates without the text box.
    const report = detectAmbiguity(sketch({ description: "" }));
    expect(kindsOf(report)).not.toContain("assumed-instrument");
    expect(kindsOf(report)).not.toContain("assumed-timeframe");
  });
});

describe("detectAmbiguity — what was never said at all", () => {
  test("distinguishes having no entry rules from having none that compiled", () => {
    // Both block, and the trader's next move differs: one has to write a rule, the
    // other has to make the rules they wrote measurable. One shared message would
    // send half of them the wrong way.
    const report = detectAmbiguity(sketch({ entryConditions: [] }));
    const blocking = of(report, "no-entry");
    expect(blocking).toHaveLength(1);
    expect(blocking[0]?.subject).toBe("No entry rules");
    expect(blocking[0]?.severity).toBe("blocking");
    expect(report.backtestable).toBe(false);
  });

  test("warns when nothing says where the trade ends, since the exit decides the result", () => {
    // A backtest with no stated exit has to invent one, and whatever it invents is what
    // most of the reported edge actually measures.
    const report = detectAmbiguity(sketch({ exitConditions: [] }));
    expect(of(report, "no-exit")).toHaveLength(1);
    expect(of(report, "no-exit")[0]?.severity).toBe("warning");
  });

  test("warns about a missing stop, and stops warning once the trader mentions one", () => {
    // Paired deliberately: a warning that cannot be resolved by answering it is worse
    // than no warning, because it stays on screen after the trader has done the work.
    const without = detectAmbiguity(
      sketch({ description: "Long cable on the hourly above the previous day high." }),
    );
    expect(kindsOf(without)).toContain("no-stop");
    expect(kindsOf(detectAmbiguity(sketch()))).not.toContain("no-stop");
  });
});

describe("detectAmbiguity — every finding has to be answerable", () => {
  test("gives every finding a subject, a detail and a question that ends in a '?'", () => {
    // The panel renders these three strings verbatim. An empty question is a dead end
    // on screen — the trader is told something is wrong and given nothing to answer —
    // and a question that is really a statement invites more prose instead of the
    // number or level a condition needs.
    const reports = [clearSketch, vagueSketch, droppedSketch, sketch({ entryConditions: [] })].map(
      detectAmbiguity,
    );
    const findings = reports.flatMap((r) => r.findings);
    expect(findings.length).toBeGreaterThan(10);
    for (const finding of findings) {
      expect(finding.subject.length).toBeGreaterThan(0);
      expect(finding.detail.length).toBeGreaterThan(0);
      expect(finding.question.endsWith("?")).toBe(true);
    }
  });
});

describe("detectAmbiguity — offering a way to answer, not just a complaint", () => {
  /** A description written to hit several overlapping vocabularies at once. */
  const overlapping = sketch({
    description:
      "I take the daily bias, wait for a market structure shift on the higher timeframe, " +
      "then enter from the order block when the trend agrees and momentum is strong.",
    entryConditions: [],
    exitConditions: [],
  });

  test("offers the spec's four definitions for a market structure shift, in its order", () => {
    // These four are quoted from the spec against this exact term. Asserted in order and
    // in full because they are the product's promise rather than this module's idea: a
    // paraphrase that drifts is how a specified behaviour quietly stops being the one
    // that was specified.
    //
    // Read off `overlapping` rather than `vagueSketch`, where the same words are a
    // condition the engine rejected: there the rule-level finding wins and carries the
    // engine's own reason instead of a shortlist. The options are for the phrase that
    // only ever appeared in the prose.
    const finding = of(detectAmbiguity(overlapping), "unmeasurable-term").find((f) =>
      f.subject.toLowerCase().includes("market structure shift"),
    );
    expect(finding?.options).toEqual([
      "A candle closes beyond the previous swing",
      "The level breaks by a minimum number of points",
      "The level breaks by a percentage",
      "A custom rule you write yourself",
    ]);
  });

  test("does not call a higher-timeframe rule subjective, because it is not", () => {
    // A trader who writes "on the higher timeframe" knows exactly which chart they mean.
    // The obstacle is on the engine's side — one run compiles against one series of bars
    // — so calling the rule subjective is simply false, and offering ways to "define" it
    // answers a question they did not ask. It asks how to handle it instead, and the
    // options are the routes out of a structural limit rather than definitions.
    const finding = of(detectAmbiguity(overlapping), "unmeasurable-term").find(
      (f) => f.subject.toLowerCase() === "higher timeframe",
    );
    expect(finding?.detail).not.toContain("subjective");
    expect(finding?.question).toBe('How should "higher timeframe" be handled?');
    expect(finding?.options?.length).toBeGreaterThan(0);
  });

  test("reports each phrase once, however many vocabularies it appears in", () => {
    // Terms overlap by nature — "bias" belongs in the trend list and "daily bias" reads
    // just as naturally as a higher-timeframe phrase — and a phrase matched by two
    // entries would be shown twice under two headings and counted twice in the clarity
    // denominator, marking a strategy down for one gap the trader can only fix once.
    // Asserted on a deliberately overlapping description so that adding a term to one
    // list and forgetting it is in another fails here rather than on screen.
    const subjects = detectAmbiguity(overlapping)
      .findings.filter((f) => f.kind === "unmeasurable-term" || f.kind === "vague-term")
      .map((f) => f.subject.toLowerCase());
    expect(subjects.length).toBeGreaterThan(2);
    expect(new Set(subjects).size).toBe(subjects.length);
  });

  test("leaves options off a term with no conventional shortlist", () => {
    // "Strong" has no four canonical readings to offer — the answer is a number, and the
    // question asks for one. An invented shortlist here would be the same silent
    // invention this module exists to stop, just moved into the help text.
    const vague = of(detectAmbiguity(overlapping), "vague-term").find(
      (f) => f.subject.toLowerCase() === "strong",
    );
    expect(vague).toBeDefined();
    expect(vague?.options).toBeUndefined();
  });
});

describe("probeBars", () => {
  test("returns identical bars on every call, so a rule's verdict never changes", () => {
    // The whole design rests on this. The report is a yes/no about the *text* of a
    // rule, obtained by compiling it against these bars; a random generator would make
    // the same strategy testable on one render and untestable on the next, and the
    // panel would contradict itself while the trader watched.
    expect(probeBars()).toEqual(probeBars());
  });

  test("spans enough history and enough days that nothing fails for want of bars", () => {
    // 600 hourly bars over 25 calendar days is not arbitrary: a 200-period EMA needs
    // the history, "previous day" and 20-bar rolling levels need the days, and a
    // session filter needs each session window to occur several times. Short bars would
    // make a perfectly testable rule look unmeasurable.
    const bars = probeBars();
    expect(bars.close).toHaveLength(600);
    for (const series of [bars.time, bars.open, bars.high, bars.low, bars.volume]) {
      expect(series).toHaveLength(600);
    }
    const days = new Set(bars.time.map((t) => new Date(t).toISOString().slice(0, 10)));
    expect(days.size).toBeGreaterThanOrEqual(25);
    // An inverted bar would make candle-pattern rules resolve against a shape no market
    // produces, so the probe would answer a question about impossible bars.
    expect(bars.high.filter((high, i) => high < (bars.low[i] ?? Infinity))).toHaveLength(0);
  });
});

describe("clarityLabel", () => {
  test.each([
    [100, "Fully testable"],
    [90, "Fully testable"],
    [89, "Mostly testable"],
    [70, "Mostly testable"],
    [69, "Partly testable"],
    [40, "Partly testable"],
    [39, "Largely untested"],
    [0, "Largely untested"],
  ])("labels %i as %p", (score, label) => {
    // The boundaries are asserted from both sides because the headline is the only
    // part most traders read. An off-by-one at 90 would call a strategy with a tenth of
    // itself untested "fully testable", which is the exact claim this module exists to
    // stop the app making.
    expect(clarityLabel(score)).toBe(label);
  });
});
