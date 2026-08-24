/**
 * `aiService.parseStrategy` — what the builder claims a trader said.
 *
 * WHY THIS NEEDS TESTS
 * This function used to return a 3R target and three risk lines as constants, for every
 * input. A trader who typed one sentence about an entry got back a complete-looking
 * strategy carrying an exit they had never chosen, and because the exit decides most of
 * a backtest's result, the headline figure was largely measuring a rule the app had
 * invented. Nothing failed; the numbers were just about a different strategy.
 *
 * So most of what follows asserts an *absence*. That is the fragile direction: a future
 * change that reintroduces a helpful default would break no assertion phrased as "this
 * value is correct", and the silent invention would be back. Each empty-array assertion
 * below is there to fail loudly at that moment.
 *
 * The last block runs the draft through `detectAmbiguity`, because the two halves only
 * work as a pair — extraction that returns nothing is honest but useless unless the gap
 * it leaves is then reported to the trader. That test is the one that proves a trader
 * who says nothing about an exit is *told* so, rather than simply not lied to.
 */

import { describe, expect, test } from "bun:test";

import { aiService, type ParsedStrategyDraft } from "../../../src/lib/services/index.ts";
import { detectAmbiguity } from "../../../src/lib/strategy/ambiguity.ts";

/**
 * Every fixture parsed once, up front.
 *
 * `parseStrategy` sleeps 1100ms to make the builder's thinking state visible, so parsing
 * per assertion would put a minute of wall-clock sleep in this file. Top-level await and
 * one `Promise.all` keeps the whole thing at roughly the cost of a single call.
 */
const DESCRIPTIONS = {
  /** An entry and nothing else — the case the constants used to paper over. */
  entryOnly: "Buy EUR/USD when price breaks above the previous day high on the hourly.",
  /** Stated in R. */
  targetR: "Long GBP/USD above the previous day high on the hourly, target 3R.",
  /** The same intent written as a ratio, which traders do about as often. */
  targetRatio: "Long GBP/USD above the previous day high on the hourly, 1:2 risk reward.",
  /** Names a target without ever saying how big. */
  targetVague: "Long GBP/USD above the previous day high on the hourly, then take profit.",
  /** An exit stated as a condition rather than a number. */
  structureExit: "Buy BTC above the previous day high, exit on an opposing structure break.",
  /** All three risk lines the function used to assert unconditionally. */
  fullRisk:
    "Buy EUR/USD above the previous day high on the hourly. Risk 1% of equity per trade, " +
    "stop below the previous day low, maximum one open position.",
  /** Period and threshold both present — the pair that used to collide. */
  rsiPeriodAndThreshold: "Long EUR/USD when RSI(14) is above 70 on the hourly.",
  /** Threshold only. The period is unstated, so 14 is the convention, not an invention. */
  rsiThresholdOnly: "Long EUR/USD when RSI is above 70 on the hourly.",
  /** A single-digit period, which the old two-digit-only match could not see. */
  rsiShortPeriod: "Long EUR/USD when RSI(9) is above 70 on the hourly.",
  /** "below" appears in a different rule entirely. */
  rsiDirectionElsewhere:
    "Sell EUR/USD when price closes below the previous day low and RSI is above 70.",
  /** Names the indicator, never says what it is compared to. */
  rsiNoThreshold: "Long EUR/USD when RSI turns up on the hourly.",
} as const;

const keys = Object.keys(DESCRIPTIONS) as (keyof typeof DESCRIPTIONS)[];
const parsed = Object.fromEntries(
  await Promise.all(
    keys.map(async (key) => [key, await aiService.parseStrategy(DESCRIPTIONS[key])] as const),
  ),
) as Record<keyof typeof DESCRIPTIONS, ParsedStrategyDraft>;

const values = (draft: ParsedStrategyDraft) => draft.exitConditions.map((c) => c.value);

/** The RSI rule, if extraction produced one at all. */
const rsiOf = (draft: ParsedStrategyDraft) =>
  draft.entryConditions.find((c) => c.category === "indicator" && /^rsi/i.test(c.subject));

describe("parseStrategy — exits", () => {
  test("returns none when the description never mentions one", () => {
    // The regression that mattered. This used to come back with a 3R target and an
    // opposing-structure-break exit, neither of which appears anywhere in the sentence.
    expect(parsed.entryOnly.exitConditions).toEqual([]);
  });

  test("reads the reward multiple the trader actually wrote", () => {
    expect(values(parsed.targetR)).toEqual(["3R fixed target"]);
  });

  test("reads a ratio as its reward multiple, since 1:2 and 2R are the same instruction", () => {
    expect(values(parsed.targetRatio)).toEqual(["2R fixed target"]);
  });

  test("records that a target was named without inventing its size", () => {
    // Halfway between the two honest answers, and the useful one: the trader gets a row
    // saying the app noticed the target and still needs the number, rather than either
    // silence or a made-up multiple.
    expect(values(parsed.targetVague)).toEqual(["Stated target — value not given"]);
  });

  test("keeps a conditional exit as a condition", () => {
    const exits = parsed.structureExit.exitConditions;
    expect(values(parsed.structureExit)).toEqual(["Opposing structure break"]);
    // First exit joins with IF, not OR. An OR with nothing before it reads, in the logic
    // tree, as an alternative to a rule that is not on screen.
    expect(exits[0]?.join).toBe("IF");
  });
});

describe("parseStrategy — risk notes", () => {
  test("returns none when the description states no risk at all", () => {
    // Three sentences about risk management used to be attached here regardless, which
    // made every strategy in the library look risk-managed.
    expect(parsed.entryOnly.riskNotes).toEqual([]);
  });

  test("extracts each risk instruction the trader gave", () => {
    expect(parsed.fullRisk.riskNotes).toEqual([
      "Risk 1% of equity per trade",
      "Stop below the previous day low",
      "Maximum one open position per instrument",
    ]);
  });
});

describe("parseStrategy — RSI", () => {
  test("reads the threshold from the comparison, not the period from the name", () => {
    // The bug this file's opening note describes, in a second form. "RSI(14) above 70"
    // used to compile to *RSI above 14*, because the match took whichever two-digit run
    // came first and that is the period. Nothing failed: the backtest ran a real rule,
    // just not the trader's, and one that is true on almost every bar — so the strategy
    // looked like it had an RSI filter while having no filter at all.
    const rsi = rsiOf(parsed.rsiPeriodAndThreshold);
    expect(rsi?.subject).toBe("RSI(14)");
    expect(rsi?.value).toBe("70");
    expect(rsi?.operator).toBe("above");
  });

  test("defaults the period to 14 when the trader gives only a threshold", () => {
    // 14 is Wilder's period and every charting package's default, so this is the
    // convention rather than an invention. The threshold is still the trader's.
    const rsi = rsiOf(parsed.rsiThresholdOnly);
    expect(rsi?.subject).toBe("RSI(14)");
    expect(rsi?.value).toBe("70");
  });

  test("keeps a single-digit period instead of dropping the rule", () => {
    // The old pattern required exactly two digits, so "RSI(9)" matched nothing and the
    // whole condition vanished — the silent-omission failure, not a wrong value.
    // `rules.ts` resolves any period, so passing 9 through is safe rather than unmapped.
    const rsi = rsiOf(parsed.rsiShortPeriod);
    expect(rsi?.subject).toBe("RSI(9)");
    expect(rsi?.value).toBe("70");
  });

  test("takes its direction from its own comparison, not from elsewhere in the prose", () => {
    // Direction used to come from testing the entire description for "below", so an
    // unrelated "closes below the previous day low" inverted this rule into RSI *below*
    // 70 — the exact opposite of what was written, and again with nothing failing.
    const rsi = rsiOf(parsed.rsiDirectionElsewhere);
    expect(rsi?.operator).toBe("above");
    expect(rsi?.value).toBe("70");
  });

  test("produces no rule when the indicator is named but never compared", () => {
    // Phrased as an absence, like the exit tests above: "RSI turns up" carries no
    // threshold, and guessing one would be the same class of invention. The gap is
    // reported to the trader by `detectAmbiguity` instead.
    expect(rsiOf(parsed.rsiNoThreshold)).toBeUndefined();
  });
});

describe("parseStrategy feeding detectAmbiguity", () => {
  test("a draft is a sketch, so the gaps extraction leaves are the gaps reported", () => {
    // The pair is the point. `detectAmbiguity` takes a structural sketch rather than the
    // draft type because the draft lives behind the Supabase-facing service layer, and
    // this asserts the two shapes have not drifted apart — a draft is passed straight in
    // with no adapter. If a field is ever added to the sketch, this stops compiling,
    // which is the earliest possible warning.
    const report = detectAmbiguity(parsed.entryOnly);
    expect(report.findings.some((f) => f.kind === "no-exit")).toBe(true);
  });

  test("silence about the exit becomes a question on screen, not a quiet default", () => {
    // Read together with the first test in this file: that one proves the app no longer
    // invents an exit, this one proves it says so instead. Either alone would be a worse
    // product than what came before — a strategy with no exit and no mention of it is
    // just a subtler version of the same missing information.
    const withExit = detectAmbiguity(parsed.targetR);
    const without = detectAmbiguity(parsed.entryOnly);
    expect(withExit.findings.some((f) => f.kind === "no-exit")).toBe(false);
    const noExit = without.findings.find((f) => f.kind === "no-exit");
    expect(noExit?.severity).toBe("warning");
    expect(noExit?.question.endsWith("?")).toBe(true);
  });
});
