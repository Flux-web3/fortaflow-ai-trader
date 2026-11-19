/**
 * Sprint 03 strategy authoring (FFB-005 / FFR-002 / AC-SB-*): the parser's honesty, the
 * canonical draft, the review items, and the text-first clarification interview.
 *
 * Everything here runs the real parser, the real validator (detectAmbiguity, which reads
 * the backtest compiler's vocabulary) and the engine's real exit parser. Nothing is mocked.
 */
import { describe, expect, test } from "bun:test";
import { aiService, PLACEHOLDER_INSTRUMENT } from "../../../src/lib/services/index.ts";
import { buildExitPlan } from "../../../src/lib/backtest/exits.ts";
import {
  dispositionsPayload,
  limitationSummary,
  provenanceLabel,
  readiness,
} from "../../../src/lib/strategy/confirmation.ts";
import {
  emptyDraft,
  fromParsed,
  reviewFor,
  setInstrument,
  authoringForStorage,
  draftFromDefinition,
  modelNumberItems,
  setTimeframe,
  toStrategyInput,
  type StrategyDraft,
} from "../../../src/lib/strategy/draft.ts";
import {
  answerInWords,
  applyAnswer,
  openQuestions,
  readyForReview,
  startInterview,
} from "../../../src/lib/strategy/interview.ts";
import { instrumentsNamedIn, interestCoverage } from "../../../src/lib/markets/support.ts";

const parse = async (text: string) =>
  fromParsed(await aiService.parseStrategy(text), emptyDraft("text"), "keyword-parser");
const kinds = (text: string) => parse(text).then((d) => reviewFor(d).map((i) => i.kind));

const FULL_CRYPTO =
  "Long BTC on the 1 hour when RSI(14) is above 60 during London. Stop 1.5x ATR, target 2R, risk 0.5% of equity.";
const FULL_FOREX =
  "Short EUR/USD on the 15 min when price breaks above the previous day high in New York. Stop 20 pips, take profit at 3R.";

describe("parser: provenance and no silent defaults", () => {
  test("a fully specified crypto strategy needs no instrument or timeframe assumption", async () => {
    const draft = await parse(FULL_CRYPTO);
    expect(draft.instruments).toEqual(["BTC/USD"]);
    expect(draft.market).toBe("Crypto");
    expect(draft.timeframe).toBe("H1");
    expect(draft.assumptions).toEqual([]);
    expect(draft.authoring.interpreter).toBe("keyword-parser");
    expect(draft.authoring.originalText).toBe(FULL_CRYPTO);
  });

  test("a fully specified forex strategy maps its stop and target to the fields the engine reads", async () => {
    const draft = await parse(FULL_FOREX);
    expect(draft.instruments).toEqual(["EUR/USD"]);
    expect(draft.timeframe).toBe("M15");
    expect(draft.risk.stopLoss).toBe("20 pips");
    expect(draft.risk.takeProfit).toBe("3R");
    // The engine's own exit parser must read exactly what the trader said.
    const plan = buildExitPlan(toStrategyInput({ ...draft, name: "x" }).risk);
    expect(plan.stop).toEqual({ kind: "pips", pips: 20 });
    expect(plan.target).toEqual({ kind: "r", multiple: 3 });
    expect(plan.notes).toEqual([]);
  });

  test("no instrument: a placeholder is used and recorded as an assumption, never as the trader's", async () => {
    const draft = await parse("Go long when RSI(14) is above 70 on the 4 hour.");
    expect(draft.instruments).toEqual([PLACEHOLDER_INSTRUMENT]);
    expect(draft.assumptions.map((a) => a.field)).toEqual(["instrument"]);
    expect(
      reviewFor(draft).some(
        (i) => i.kind === "assumed-instrument" && i.options.includes("accepted-assumption"),
      ),
    ).toBe(true);
  });

  test("no timeframe: the placeholder is an assumption to accept or change", async () => {
    const draft = await parse("Long EUR/USD when RSI(14) is above 70.");
    expect(draft.assumptions.map((a) => a.field)).toEqual(["timeframe"]);
    expect(reviewFor(draft).some((i) => i.kind === "assumed-timeframe")).toBe(true);
  });

  test("USD/JPY is read as USD/JPY (it used to fall through to EUR/USD)", async () => {
    expect(
      (await parse("Long USD/JPY on the 1 hour when RSI(14) is above 70")).instruments,
    ).toEqual(["USD/JPY"]);
  });

  test("conflicting instruments are reported, not silently resolved", async () => {
    expect(await kinds("Long BTC or ETH on the 1 hour when RSI(14) is above 70")).toContain(
      "conflicting-instruments",
    );
    expect(instrumentsNamedIn("Trade gold and the nasdaq")).toEqual(["XAU/USD", "US100"]);
  });

  test("an unsupported instrument is surfaced, not replaced by EUR/USD quietly", async () => {
    const items = await kinds("Buy AAPL on the daily when RSI(14) is below 30");
    expect(items).toContain("unsupported-instrument");
    expect(items).toContain("assumed-instrument");
  });

  test("an instrument outside the MVP boundary is labelled as such", async () => {
    expect(await kinds("Long XAU on the 1 hour when RSI(14) is above 70")).toContain(
      "outside-mvp-instrument",
    );
  });

  test("no entry condition is blocking; no exit and no stop are disclosed", async () => {
    const items = reviewFor(await parse("I like trading EUR/USD on the 1 hour."));
    expect(items.find((i) => i.kind === "no-entry")?.blocking).toBe(true);
    expect(items.some((i) => i.kind === "no-exit")).toBe(true);
    expect(items.some((i) => i.kind === "no-stop")).toBe(true);
  });

  test("subjective phrases are flagged, not converted into rules", async () => {
    const items = await kinds(
      "Long EUR/USD on the 1 hour on strong momentum and a clean breakout with good volatility.",
    );
    expect(
      items.filter((k) => k === "vague-term" || k === "unmeasurable-term").length,
    ).toBeGreaterThan(0);
  });

  test("multiple sessions are recorded as only partly captured", async () => {
    const draft = await parse(
      "Long EUR/USD on the 1 hour when RSI(14) is above 70 in London or New York.",
    );
    expect(draft.notes.map((n) => n.kind)).toContain("partial-session");
  });

  test("explicit risk clauses are kept as notes and as fields", async () => {
    const draft = await parse(FULL_CRYPTO);
    expect(draft.risk.riskPerTradePct).toBe(0.5);
    expect(draft.riskNotes.some((n) => n.startsWith("Risk 0.5%"))).toBe(true);
  });

  test("nothing invented at save: no London-only filter, no 3% daily stop, no 3R target", async () => {
    const input = toStrategyInput({
      ...(await parse("Long EUR/USD on the 1 hour when RSI(14) is above 70")),
      name: "x",
    });
    expect(input.sessions).toEqual([]);
    expect(input.risk.maxDailyLossPct).toBe(0);
    expect(input.risk.takeProfit).toBe("");
    expect(input.risk.stopLoss).toBe("");
  });

  test("provenance labels never claim AI for the keyword parser", () => {
    expect(provenanceLabel({ provenance: "text-parser", edited: false })).toContain("not AI");
    expect(provenanceLabel({ provenance: "chart-model", edited: true })).toContain(
      "then edited by you",
    );
  });
});

describe("guided drafts", () => {
  test("an empty guided draft is blocked on name, instrument, timeframe and entry", () => {
    const blocking = reviewFor(emptyDraft("guided"))
      .filter((i) => i.blocking)
      .map((i) => i.kind);
    expect(blocking).toEqual(
      expect.arrayContaining(["no-name", "no-instrument", "no-timeframe", "no-entry"]),
    );
  });

  test("choosing an instrument and timeframe explicitly clears the assumptions", async () => {
    let draft = await parse("Go long when RSI(14) is above 70.");
    draft = setTimeframe(setInstrument(draft, "BTC/USD"), "H4");
    expect(draft.assumptions).toEqual([]);
    expect(draft.market).toBe("Crypto");
  });

  test("toStrategyInput refuses a draft with no timeframe rather than defaulting one", () => {
    expect(() => toStrategyInput(emptyDraft("guided"))).toThrow(/timeframe/i);
  });
});

describe("dispositions and readiness", () => {
  test("every open item needs a disposition and the attestation; blocking items cannot be waived", async () => {
    const draft = await parse("Go long when RSI(14) is above 70 on strong momentum.");
    const items = reviewFor({ ...draft, name: "x" });
    expect(readiness(items, {}, true).ready).toBe(false);
    const chosen = Object.fromEntries(
      items.filter((i) => !i.blocking).map((i) => [i.key, i.options[0]!]),
    );
    expect(readiness(items, chosen, false).ready).toBe(false);
    expect(readiness(items, chosen, true).ready).toBe(items.every((i) => !i.blocking));
    const payload = dispositionsPayload(items, chosen);
    expect(payload.length).toBe(items.filter((i) => !i.blocking).length);
    expect(limitationSummary(payload).every((line) => !line.includes("accepted-assumption"))).toBe(
      true,
    );
  });
});

describe("text-first clarification interview", () => {
  test("a complete description asks only what is genuinely missing", async () => {
    const draft = { ...(await parse(FULL_CRYPTO)), name: "Complete" };
    const questions = openQuestions(startInterview(draft));
    expect(questions.map((q) => q.kind)).not.toContain("instrument");
    expect(questions.map((q) => q.kind)).not.toContain("timeframe");
    expect(questions.map((q) => q.kind)).not.toContain("stop");
    expect(questions.map((q) => q.kind)).not.toContain("target");
  });

  test("an incomplete description gets targeted questions with a reason and a consequence", async () => {
    const questions = openQuestions(
      startInterview(await parse("Go long when RSI(14) is above 70.")),
    );
    const kindsAsked = questions.map((q) => q.kind);
    expect(kindsAsked).toEqual(
      expect.arrayContaining(["instrument", "timeframe", "stop", "target"]),
    );
    for (const q of questions) {
      expect(q.why.length).toBeGreaterThan(10);
      expect(q.ifUnknown.length).toBeGreaterThan(10);
    }
  });

  test("answers update the same draft and are never asked again", async () => {
    let state = startInterview(await parse("Go long when RSI(14) is above 70."));
    const ask = (kind: string) => openQuestions(state).find((q) => q.kind === kind)!;
    state = applyAnswer(state, ask("instrument"), { type: "choice", value: "ETH/USD" });
    state = applyAnswer(state, ask("timeframe"), { type: "choice", value: "H4" });
    state = applyAnswer(state, ask("stop"), { type: "number", value: 1.5, unit: "atr" });
    state = applyAnswer(state, ask("target"), { type: "number", value: 2, unit: "r" });
    expect(state.draft.instruments).toEqual(["ETH/USD"]);
    expect(state.draft.timeframe).toBe("H4");
    expect(state.draft.assumptions).toEqual([]);
    const plan = buildExitPlan(toStrategyInput({ ...state.draft, name: "x" }).risk);
    expect(plan.stop).toEqual({ kind: "atr", multiple: 1.5, period: 14 });
    expect(plan.target).toEqual({ kind: "r", multiple: 2 });
    const remaining = openQuestions(state).map((q) => q.kind);
    for (const kind of ["instrument", "timeframe", "stop", "target"])
      expect(remaining).not.toContain(kind);
    expect(state.draft.authoring.conversation.filter((e) => e.kind === "answer")).toHaveLength(4);
    expect(state.draft.authoring.originalText).toBe("Go long when RSI(14) is above 70.");
  });

  test("'I don't know' is accepted, invents nothing, and states the consequence", async () => {
    let state = startInterview({
      ...(await parse("Long EUR/USD on the 1 hour when RSI(14) is above 70.")),
      name: "x",
    });
    const stop = openQuestions(state).find((q) => q.kind === "stop")!;
    state = applyAnswer(state, stop, { type: "unknown" });
    expect(state.draft.risk.stopLoss).toBe("");
    expect(state.presetDispositions[stop.reviewKey!]).toBe("acknowledged-limitation");
    expect(state.draft.authoring.conversation.at(-1)!.text).toContain("1.5x ATR(14)");
  });

  test("a subjective term is never turned into a rule by guesswork", async () => {
    let state = startInterview({
      ...(await parse("Long EUR/USD on the 1 hour on strong momentum.")),
      name: "x",
    });
    const term = openQuestions(state).find((q) => q.kind === "define-term")!;
    expect(term).toBeDefined();
    const before = state.draft.entryConditions.length;
    state = applyAnswer(state, term, { type: "text", value: "ROC above 2%" });
    expect(state.draft.entryConditions.length).toBe(before);
    expect(state.presetDispositions[term.reviewKey!]).toBe("acknowledged-limitation");
  });

  test("invalid answers are refused rather than stored", async () => {
    const state = startInterview(await parse("Go long when RSI(14) is above 70."));
    const stop = openQuestions(state).find((q) => q.kind === "stop")!;
    expect(() => applyAnswer(state, stop, { type: "number", value: -2, unit: "atr" })).toThrow();
    const instrument = openQuestions(state).find((q) => q.kind === "instrument")!;
    expect(() => applyAnswer(state, instrument, { type: "choice", value: "AAPL" })).toThrow();
  });

  test("readyForReview is never a confirmation, just the absence of open questions", async () => {
    const state = startInterview({ ...(await parse(FULL_CRYPTO)), name: "x" });
    const open = openQuestions(state);
    expect(readyForReview(state)).toBe(open.length === 0);
  });
});

describe("market interest is not instrument support", () => {
  test("equities interest enables nothing; forex lists the MVP instruments; metals are outside MVP", () => {
    expect(interestCoverage("Equities").mvpInstruments).toEqual([]);
    expect(interestCoverage("Forex").mvpInstruments).toEqual(["EUR/USD", "GBP/USD", "USD/JPY"]);
    expect(interestCoverage("Metals").outsideMvpInstruments).toEqual(["XAU/USD"]);
  });
});

describe("switching modes loses nothing (AC-SB-19, no silent loss)", () => {
  test("text read into a block-built draft adds rules, keeps explicit choices and records the conflict", async () => {
    let guided = setTimeframe(
      setInstrument({ ...emptyDraft("guided"), name: "Mine" }, "BTC/USD"),
      "H4",
    );
    guided = {
      ...guided,
      entryConditions: [
        {
          id: "b1",
          category: "indicator",
          subject: "EMA(20)",
          operator: "crosses_above",
          value: "EMA(50)",
          join: "IF",
        },
      ],
    };
    const parsed = await aiService.parseStrategy("Long ETH on the 1 hour when RSI(14) is above 70");
    const merged = fromParsed(parsed, guided, "keyword-parser");
    expect(merged.instruments).toEqual(["BTC/USD"]);
    expect(merged.timeframe).toBe("H4");
    expect(merged.entryConditions.some((c) => c.subject === "EMA(20)")).toBe(true);
    expect(merged.entryConditions.some((c) => /^RSI/.test(c.subject))).toBe(true);
    expect(merged.notes.map((n) => n.kind)).toEqual(
      expect.arrayContaining(["source-conflict-instrument", "source-conflict-timeframe"]),
    );
    expect(merged.name).toBe("Mine");
  });
});

describe("stored version → review (the strategy page's confirmation)", () => {
  test("a saved definition reads back into the same review, assumptions included", async () => {
    const draft = { ...(await parse(FULL_FOREX)), name: "NY breakout" };
    const stored = { ...toStrategyInput(draft), actions: [] };
    const authoring = authoringForStorage(draft) as unknown as Record<string, unknown>;
    const back = draftFromDefinition(stored, authoring);
    expect(back.instruments).toEqual(draft.instruments);
    expect(back.timeframe).toBe(draft.timeframe);
    expect(back.risk.stopLoss).toBe(draft.risk.stopLoss);
    expect(back.risk.takeProfit).toBe(draft.risk.takeProfit);
    expect(
      reviewFor(back)
        .map((i) => i.kind)
        .sort(),
    ).toEqual(
      reviewFor(draft)
        .map((i) => i.kind)
        .sort(),
    );
  });

  test("a stored 0 risk is read as 'not declared', not as 0%", async () => {
    const draft = { ...(await parse(FULL_FOREX)), name: "x" };
    const stored = {
      ...toStrategyInput({ ...draft, risk: { ...draft.risk, riskPerTradePct: null } }),
      actions: [],
    };
    expect(draftFromDefinition(stored).risk.riskPerTradePct).toBeNull();
  });
});

describe("defects found by the browser journeys", () => {
  test("'RSI crosses above 30' is a cross, not a level, and nothing is dropped", async () => {
    const draft = await parse("I go long when RSI(14) crosses above 30.");
    const rsi = draft.entryConditions.find((c) => c.subject === "RSI(14)");
    expect(rsi?.operator).toBe("crosses_above");
    expect(
      reviewFor(draft).some((i) => i.kind === "dropped-phrase" && i.subject === "crosses"),
    ).toBe(false);
    const below = await parse("Short when RSI(14) crosses below 70.");
    expect(below.entryConditions.find((c) => c.subject === "RSI(14)")?.operator).toBe(
      "crosses_below",
    );
  });

  test("the placeholder instrument never becomes a rule that contradicts the chosen one", async () => {
    let draft = await parse("I go long when RSI(14) is above 60.");
    expect(draft.entryConditions.some((c) => c.category === "instrument")).toBe(false);
    draft = setInstrument(draft, "BTC/USD");
    const subjects = reviewFor(draft).map((i) => i.subject);
    expect(subjects.some((s) => /EUR\/USD/.test(s))).toBe(false);
  });
});

describe("the model is never the source of a number", () => {
  const modelDraft = (text: string, rsiValue: string): StrategyDraft => {
    const d = emptyDraft("text");
    return {
      ...d,
      authoring: { ...d.authoring, interpreter: "model" as const, originalText: text },
      entryConditions: [
        {
          id: "m1",
          category: "indicator" as const,
          subject: "RSI(14)",
          operator: "above",
          value: rsiValue,
          join: "IF" as const,
        },
      ],
    };
  };

  test("a number the trader wrote is not flagged", () => {
    expect(modelNumberItems(modelDraft("Long when RSI(14) is above 60", "60"))).toEqual([]);
  });

  test("a number the model supplied is a review item to accept or edit", () => {
    const items = modelNumberItems(modelDraft("Long when RSI(14) is strong", "60"));
    expect(items.map((i) => i.subject)).toEqual(["RSI(14) above 60: 60"]);
    expect(items[0]?.options).toEqual(["accepted-assumption"]);
    expect(
      reviewFor(modelDraft("Long when RSI(14) is strong", "60")).some(
        (i) => i.kind === "model-number",
      ),
    ).toBe(true);
  });

  test("an answer the trader gave counts as their own words", () => {
    const d = modelDraft("Long when RSI(14) is strong", "60");
    const answered = {
      ...d,
      authoring: {
        ...d.authoring,
        conversation: [
          { role: "trader" as const, kind: "answer" as const, text: "above 60", at: "" },
        ],
      },
    };
    expect(modelNumberItems(answered)).toEqual([]);
  });

  test("the keyword parser's drafts are not subject to it", () => {
    const d = modelDraft("Long when RSI(14) is strong", "60");
    expect(
      modelNumberItems({ ...d, authoring: { ...d.authoring, interpreter: "keyword-parser" } }),
    ).toEqual([]);
  });
});

describe("malformed conditions are reported, never a crash", () => {
  test("a condition with no category and an unknown operator is an untestable item", () => {
    const d = emptyDraft("text");
    const malformed = {
      ...d,
      instruments: ["BTC/USD"],
      timeframe: "H1" as const,
      entryConditions: [
        { id: "x", subject: "RSI(14)", operator: "is above", value: "60", join: "IF" },
      ] as unknown as typeof d.entryConditions,
    };
    expect(() => reviewFor(malformed)).not.toThrow();
    expect(reviewFor(malformed).some((i) => i.kind === "untestable-rule")).toBe(true);
  });
});

describe("AC-SB-03: time-based exits are typed; day and clock rules are visible, never dropped", () => {
  test("time exits round-trip through the stored definition and reach the engine's plan", async () => {
    const draft = {
      ...(await parse(FULL_FOREX)),
      name: "t",
      risk: { ...(await parse(FULL_FOREX)).risk, maxBarsInTrade: 12, flatAtUtcDayEnd: true },
    };
    const stored = { ...toStrategyInput(draft), actions: [] };
    expect(stored.risk.maxBarsInTrade).toBe(12);
    expect(stored.risk.flatAtUtcDayEnd).toBe(true);
    const plan = buildExitPlan(stored.risk);
    expect(plan.maxBars).toBe(12);
    expect(plan.exitAtDayEnd).toBe(true);
    const back = draftFromDefinition(stored);
    expect(back.risk.maxBarsInTrade).toBe(12);
    expect(back.risk.flatAtUtcDayEnd).toBe(true);
  });

  test("a definition with no time exits is stored without the fields (unchanged shape)", async () => {
    const stored = toStrategyInput({ ...(await parse(FULL_FOREX)), name: "t" });
    expect("maxBarsInTrade" in stored.risk).toBe(false);
    expect("flatAtUtcDayEnd" in stored.risk).toBe(false);
  });

  test("text mode reads 'close after 8 bars' and 'no overnight' with the engine's own rules", async () => {
    const d = await parse(
      "Long EUR/USD on the 1 hour when RSI(14) crosses above 30. Close after 8 bars, no overnight.",
    );
    expect(d.risk.maxBarsInTrade).toBe(8);
    expect(d.risk.flatAtUtcDayEnd).toBe(true);
  });

  test("day-of-week and clock-time rules are reported as untestable, with dispositions", async () => {
    const d = await parse(
      "Long EUR/USD on the 1 hour when RSI(14) crosses above 30, only on Fridays, and exit at 16:00.",
    );
    const items = reviewFor(d).filter((i) => i.kind === "unsupported-time-rule");
    expect(items.map((i) => i.subject.toLowerCase()).sort()).toEqual(["16:00", "fridays"]);
    for (const item of items) {
      expect(item.blocking).toBe(false);
      expect(item.options).toEqual(["acknowledged-limitation", "excluded-from-test"]);
    }
  });

  test("the interview asks about them without offering to build a block", async () => {
    const d = await parse("Long EUR/USD on the 1 hour when RSI(14) crosses above 30 on Mondays.");
    const q = openQuestions(startInterview(d)).find((x) => /Mondays/i.test(x.prompt));
    expect(q?.buildable).toBe(false);
    expect(q?.prompt).toMatch(/cannot test/);
  });

  test("an invalid time stop blocks confirmation", () => {
    const d = {
      ...emptyDraft("guided"),
      risk: { ...emptyDraft("guided").risk, maxBarsInTrade: 0 },
    };
    expect(reviewFor(d).some((i) => i.kind === "invalid-time-stop" && i.blocking)).toBe(true);
  });
});

describe("AC-SB-13: answering in the trader's own words", () => {
  const TEXT = "I go long when RSI(14) crosses above 30 on strong momentum.";
  const q = (state: ReturnType<typeof startInterview>, kind: string) => {
    const found = openQuestions(state).find((x) => x.kind === kind);
    if (!found) throw new Error(`no ${kind} question`);
    return found;
  };

  test("complete answers update the same draft and keep the trader's words", async () => {
    let state = startInterview(await parse(TEXT));
    let r = answerInWords(state, q(state, "instrument"), "I only trade bitcoin, BTC/USD");
    expect(r.refused).toBeNull();
    state = r.state;
    expect(state.draft.instruments).toEqual(["BTC/USD"]);
    r = answerInWords(state, q(state, "timeframe"), "the 4 hour chart");
    state = r.state;
    expect(state.draft.timeframe).toBe("H4");
    r = answerInWords(state, q(state, "target"), "about 1:3");
    state = r.state;
    expect(state.draft.risk.takeProfit).toBe("3R");
    const words = state.draft.authoring.conversation
      .filter((e) => e.role === "trader")
      .map((e) => e.text);
    expect(
      words.some((w) => w.startsWith("I only trade bitcoin") && w.includes("read as: BTC/USD")),
    ).toBe(true);
    expect(words.some((w) => w.startsWith("the 4 hour chart"))).toBe(true);
    // The original description and the earlier answers are all still there.
    expect(state.draft.authoring.originalText).toBe(TEXT);
    expect(state.draft.description).toBe(TEXT);
    expect(
      openQuestions(state).some((x) => x.kind === "instrument" || x.kind === "timeframe"),
    ).toBe(false);
  });

  test("a contradictory answer is refused with the reason and the question stays open", async () => {
    const state = startInterview(await parse(TEXT));
    const before = state.draft.timeframe;
    const r = answerInWords(state, q(state, "timeframe"), "H1 or maybe the 4h");
    expect(r.refused).toMatch(/H1 and H4/);
    expect(r.state.draft.timeframe).toBe(before);
    expect(openQuestions(r.state).some((x) => x.kind === "timeframe")).toBe(true);
    // The attempt is history, not lost.
    expect(r.state.draft.authoring.conversation.some((e) => e.text === "H1 or maybe the 4h")).toBe(
      true,
    );
    expect(
      r.state.draft.authoring.conversation.some(
        (e) => e.kind === "note" && /Which timeframe/.test(e.text),
      ),
    ).toBe(true);
  });

  test("an ambiguous answer (nothing recognisable) is refused, never guessed", async () => {
    const state = startInterview(await parse(TEXT));
    const r = answerInWords(state, q(state, "stop"), "somewhere sensible");
    expect(r.refused).toMatch(/No stop distance/);
    expect(r.state.draft.risk.stopLoss).toBe("");
    const t = answerInWords(state, q(state, "stop"), "20 pips or 1.5x ATR");
    expect(t.refused).toMatch(/more than one stop/);
  });

  test("'I don't know' in words is the same as the button: consequence stated, nothing invented", async () => {
    const state = startInterview(await parse(TEXT));
    const r = answerInWords(state, q(state, "target"), "honestly I don't know yet");
    expect(r.refused).toBeNull();
    expect(r.state.draft.risk.takeProfit).toBe("");
    expect(openQuestions(r.state).some((x) => x.kind === "target")).toBe(false);
  });

  test("an unsupported instrument named in words is refused with why", async () => {
    const state = startInterview(await parse(TEXT));
    const r = answerInWords(state, q(state, "instrument"), "Apple stock");
    expect(r.refused).not.toBeNull();
    expect(r.state.draft.instruments).toEqual(state.draft.instruments);
  });

  test("a subjective term defined in words is recorded as the trader's, kept untested, not turned into a rule", async () => {
    const state = startInterview(await parse(TEXT));
    const term = openQuestions(state).find(
      (x) => x.kind === "define-term" && /strong/i.test(x.prompt),
    );
    expect(term).toBeDefined();
    const rules = state.draft.entryConditions.length;
    const r = answerInWords(state, term!, "RSI rising for three bars in a row");
    expect(r.refused).toBeNull();
    expect(r.state.draft.entryConditions.length).toBe(rules);
    expect(Object.values(r.state.presetDispositions)).toContain("acknowledged-limitation");
    expect(
      r.state.draft.authoring.conversation.some(
        (e) => e.text === "RSI rising for three bars in a row",
      ),
    ).toBe(true);
  });

  test("retry after a refusal, then a later re-edit, keeps the full history", async () => {
    let state = startInterview(await parse(TEXT));
    const first = answerInWords(state, q(state, "instrument"), "the usual one");
    expect(first.refused).not.toBeNull();
    state = first.state;
    const second = answerInWords(state, q(state, "instrument"), "ETH");
    expect(second.refused).toBeNull();
    state = second.state;
    expect(state.draft.instruments).toEqual(["ETH/USD"]);
    // Re-edit later in the blocks: the draft changes, the conversation keeps both attempts.
    const edited = setInstrument(state.draft, "BTC/USD");
    expect(edited.instruments).toEqual(["BTC/USD"]);
    const said = edited.authoring.conversation.map((e) => e.text);
    expect(said.some((t) => t === "the usual one")).toBe(true);
    expect(said.some((t) => t.startsWith("ETH"))).toBe(true);
    expect(edited.authoring.originalText).toBe(TEXT);
  });
});
