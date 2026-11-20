/**
 * Which parts of a written strategy are too vague to test, and what to ask about them.
 *
 * A trader types "buy EUR/USD when price breaks the previous day high with strong
 * momentum and I cut losses early". Three of those clauses are testable and two are
 * not, and until now nothing told them which. The parser kept what it recognised and
 * dropped the rest in silence, so the draft on screen looked like a faithful reading
 * of what they wrote. The backtest then reported a win rate for the two-thirds of the
 * strategy that survived, labelled with the name of the whole thing.
 *
 * WHERE THE VERDICT COMES FROM
 * The engine already decides what it can measure: `compileRules` returns a compiled
 * test per condition, or a `SkippedCondition` with a reason. This module asks it,
 * rather than keeping a second list of "vague phrases" beside it. That matters more
 * than the saved code — two lists drift, and the day they disagree the builder tells
 * a trader a rule is fine and the backtest quietly drops it. There is one definition
 * of testable in this app and it lives in `src/lib/backtest/rules.ts`.
 *
 * Compiling needs bars, and at builder time there are none, so this runs against a
 * synthetic set. That is sound because resolution depends on the *text* of a rule and
 * not on the numbers: `resolveOperand` reads "EMA(200)" and hands back a series
 * reference whatever the prices are. The synthetic bars only have to be long enough,
 * and span enough calendar days and sessions, that nothing fails for want of history.
 *
 * WHAT THE ENGINE CANNOT SEE
 * One class of gap is invisible to it: a clause the parser never turned into a
 * condition at all. "Strong momentum" reaches the engine as nothing, and nothing
 * compiles cleanly. So the second half of this module reads the trader's own words
 * and reports the terms that named a rule which no condition tests — measured against
 * the engine's real vocabulary, not against a guess at English.
 *
 * Nothing here imports from the service layer or the DOM. `detectAmbiguity` takes a
 * structural sketch rather than `ParsedStrategyDraft` for that reason: the draft type
 * lives in `src/lib/services`, which reaches Supabase, and this has to be testable
 * and runnable in a worker. Every `ParsedStrategyDraft` is a valid `StrategySketch`.
 */

// Relative rather than `@/`, matching the rest of `src/lib/backtest` and
// `src/lib/import`: `tsconfig.tests.json` declares no `paths`, because bun resolves
// aliases from the root config rather than from whichever config tsc was pointed at,
// so an alias here would typecheck and then fail to resolve at runtime.
import { compileRules, SeriesCache, type Bars } from "../backtest/rules";
import type { ConditionOperator, StrategyCondition, Timeframe } from "../types";

/* -------------------------------------------------------------------------- */
/* Shapes                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The part of a parsed strategy this module needs.
 *
 * Structural rather than nominal so that both `ParsedStrategyDraft` from the builder
 * and a saved `Strategy` can be passed without either of them importing this file.
 */
export interface StrategySketch {
  /** What the trader actually typed. The half the engine never sees. */
  description: string;
  instruments: string[];
  timeframe: Timeframe;
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
}

export type AmbiguityKind =
  /** A parsed condition the engine cannot compute from price bars. */
  | "untestable-rule"
  /** A term naming something not derivable from OHLCV at all. */
  | "unmeasurable-term"
  /** A subjective qualifier standing where a threshold belongs. */
  | "vague-term"
  /** A comparison with no number on the other side of it. */
  | "missing-threshold"
  /** A rule the words describe that no condition implements. */
  | "dropped-phrase"
  /** A value the draft states that the description never did. */
  | "assumed-instrument"
  | "assumed-timeframe"
  /** Nothing was said about getting out, or about the stop. */
  | "no-exit"
  | "no-stop"
  /** Nothing testable to enter on. */
  | "no-entry"
  /**
   * A day-of-week or clock-time rule. The engine has no day filter and no clock-time exit
   * (its only clock-based rule is flat at the end of the UTC day), so the run would trade
   * every day and every hour regardless. Reported, never dropped (AC-SB-03).
   */
  | "unsupported-time-rule";

export interface AmbiguityFinding {
  kind: AmbiguityKind;
  /** The trader's own words, or the rule as stated. Quoted back to them verbatim. */
  subject: string;
  /** One sentence on what is wrong with it. */
  detail: string;
  /**
   * What to ask.
   *
   * Phrased so that an answer resolves the finding, which is a stricter test than it
   * sounds: "is this rule clear?" is not a question, and "what do you mean by strong
   * momentum?" invites more prose. "Strong momentum — which reading, and above what
   * value?" names the two things a condition needs.
   */
  question: string;
  /**
   * Concrete definitions the trader can pick from, where the term has a small set of
   * conventional readings.
   *
   * The product spec asks for these by name: against "wait for a strong market
   * structure shift" it wants FortaFlow to offer "candle closes beyond previous
   * swing · breaks by minimum X points · breaks by percentage · custom rule" rather
   * than only asking what the trader meant. The difference is real — an open question
   * about a term the trader has used for years is hard to answer in the abstract,
   * while three candidate readings turn it into a choice. Absent where the term has
   * no conventional shortlist; inventing one would be guessing on their behalf.
   */
  options?: string[];
  /**
   * Whether this stops a backtest being meaningful, or merely makes it looser than
   * the strategy. Only the absence of any testable entry rule blocks: everything
   * else the engine can run and report honestly, and a trader who knows their
   * strategy is half-tested is better served than one who is refused.
   *
   * Not taken from the spec, which sets no save or backtest gate on an unresolved
   * ambiguity. Its North Star instead treats "no unresolved ambiguous conditions" as
   * a property of a *validated* system, which is a status a strategy earns rather
   * than a door it has to pass through to be saved — so nothing here refuses to
   * store a trader's work.
   */
  severity: "blocking" | "warning";
  /** Set when the finding is about a specific parsed condition. */
  conditionId?: string;
}

export interface AmbiguityReport {
  findings: AmbiguityFinding[];
  /** Stated entry and exit rules the engine compiled. */
  testableRules: number;
  /** Stated entry and exit rules in total. */
  statedRules: number;
  /**
   * Share of everything the trader said that is actually being tested, 0–100.
   *
   * The denominator is testable rules plus findings that represent a statement left
   * untested — an untestable rule, an unmeasurable or vague term, a comparison with
   * no threshold, a dropped phrase. Absences are not in it: "you did not set a stop"
   * is worth saying, but counting it as a failed statement would score a strategy
   * down for prose it never contained, and two strategies that test identically
   * would score differently on the strength of what they left out.
   */
  clarityScore: number;
  /** True when at least one entry rule compiled, so a backtest would mean something. */
  backtestable: boolean;
}

/* -------------------------------------------------------------------------- */
/* Probe bars                                                                  */
/* -------------------------------------------------------------------------- */

/** Bars long enough that nothing fails for want of history. */
const PROBE_BARS = 600;

/**
 * Synthetic hourly bars, used only to ask the engine whether a rule resolves.
 *
 * Deterministic, and deliberately not random: this feeds a yes/no question about the
 * text of a rule, and a generator that varied between calls would make the answer
 * vary too. 600 hourly bars runs from 05 to 29 January — 25 distinct UTC dates, just
 * under 25 × 24 hours — which clears the longest lookback anything in `resolveOperand`
 * reaches for, a 200-period EMA, and covers every session window several times over,
 * so a session filter has bars to match.
 *
 * The prices are a slow wave with a wider intrabar range than the body, which is
 * enough shape for the candle patterns to resolve. No claim is made that they look
 * like a market; nothing here reads their values.
 */
export function probeBars(): Bars {
  const time: number[] = [];
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];

  const start = Date.UTC(2026, 0, 5, 0, 0, 0); // a Monday, so the week starts clean
  const hour = 3_600_000;

  for (let i = 0; i < PROBE_BARS; i += 1) {
    const wave = Math.sin(i / 24) * 0.004 + Math.sin(i / 7) * 0.0012;
    const o = 1.1 + wave;
    const c = 1.1 + Math.sin((i + 1) / 24) * 0.004 + Math.sin((i + 1) / 7) * 0.0012;
    time.push(start + i * hour);
    open.push(o);
    close.push(c);
    high.push(Math.max(o, c) + 0.0006);
    low.push(Math.min(o, c) - 0.0006);
    volume.push(900 + (i % 37) * 25);
  }

  return { time, open, high, low, close, volume };
}

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * How a term is checked against the parsed conditions.
 *
 * "operator" — the term names a comparison the engine has, so it is satisfied when
 *   some condition uses one of those operators. "sweeps the Asia high" is a real
 *   rule; it is only a gap if no condition sweeps anything.
 * "mention"  — the term names a value the engine can measure, so it is satisfied
 *   when some condition mentions it on either side.
 * "never"    — the term names something no arrangement of OHLCV produces. Mentioning
 *   it is always worth reporting, however the parse went.
 */
type CheckMode = "operator" | "mention" | "never";

interface TermCheck {
  /** Written as they appear in prose. Matched on word boundaries, whitespace-flexible. */
  terms: string[];
  mode: CheckMode;
  kind: AmbiguityKind;
  /** Operators that satisfy an "operator" check. */
  operators?: ConditionOperator[];
  /** Substrings that satisfy a "mention" check, in addition to the terms themselves. */
  mentions?: string[];
  detail: string;
  /** `%s` is replaced with the matched term. */
  question: string;
  /** Conventional readings of the term, offered as a shortlist. */
  options?: string[];
}

/**
 * The terms worth checking, and nothing else.
 *
 * Kept deliberately short. A long list of every phrase a trader might use would flag
 * ordinary sentences and teach them to ignore the panel, which costs more than the
 * gaps it catches. Each entry earns its place by being both common in how traders
 * write and decidable from what the engine produced.
 */
const TERM_CHECKS: TermCheck[] = [
  {
    terms: [
      "monday",
      "mondays",
      "tuesday",
      "tuesdays",
      "wednesday",
      "wednesdays",
      "thursday",
      "thursdays",
      "friday",
      "fridays",
      "saturday",
      "saturdays",
      "sunday",
      "sundays",
      "weekend",
      "weekends",
      "weekday",
      "weekdays",
      "day of the week",
    ],
    mode: "never",
    kind: "unsupported-time-rule",
    detail:
      "Day-of-week rules cannot be tested: the engine has no day filter, so a backtest takes trades on every day.",
    question:
      "Should %s be left out of the test, or kept in the strategy knowing it is not tested?",
  },
  /* --- comparisons the engine has, that the parser may not have produced --- */
  {
    terms: ["break", "breaks", "breakout", "breaks above", "breaks below", "breaks out"],
    mode: "operator",
    operators: ["breaks", "crosses_above", "crosses_below"],
    kind: "dropped-phrase",
    detail: "The description says price breaks a level, but no rule tests a break.",
    question: "Which level is broken, and does a wick through it count or only a close beyond it?",
  },
  {
    terms: ["sweep", "sweeps", "sweeping", "liquidity sweep", "stop run", "stop hunt"],
    mode: "operator",
    operators: ["sweeps"],
    kind: "dropped-phrase",
    detail:
      "A sweep is testable — through the level intrabar, closing back — but no rule tests one.",
    question: "Which level gets swept, and on which side?",
  },
  {
    terms: ["cross", "crosses", "crossover", "crosses over", "golden cross", "death cross"],
    mode: "operator",
    operators: ["crosses_above", "crosses_below"],
    kind: "dropped-phrase",
    detail: "The description says one line crosses another, but no rule tests a cross.",
    question: "Which two series cross, and in which direction?",
  },

  /* --- values the engine can measure, that may have been dropped --- */
  {
    terms: ["rsi", "relative strength"],
    mode: "mention",
    mentions: ["rsi"],
    kind: "dropped-phrase",
    detail: "RSI is mentioned but no rule reads it.",
    question: "RSI on what period, above or below what value?",
  },
  {
    // Ahead of the moving-average entry deliberately. "Moving average convergence
    // divergence" contains "moving average", so whichever entry matches first claims
    // the phrase, and the containment guard above only suppresses the second report
    // when the first one's subject is the longer string. Hence both the long spellings
    // before the acronym: a description that writes the name out in full registers
    // the whole phrase, the moving-average entry then dedupes against it, and the
    // trader is asked about MACD rather than about a moving average they never
    // mentioned separately.
    terms: ["moving average convergence divergence", "moving average convergence", "macd"],
    mode: "mention",
    mentions: ["macd"],
    kind: "dropped-phrase",
    detail: "MACD is mentioned but no rule reads it.",
    question: "MACD compared against what — its signal line, its histogram, or zero?",
  },
  {
    // Both spellings in `mentions`, because a rule that does read a band says so as
    // either "BB upper" or "bollinger lower" depending on how it was written, and
    // only one of those contains the word "bollinger".
    terms: ["bollinger bands", "bollinger band", "bollinger", "bb"],
    mode: "mention",
    mentions: ["bollinger", "bb"],
    kind: "dropped-phrase",
    detail: "Bollinger Bands are mentioned but no rule reads one.",
    question: "Which band — upper, lower, or the middle basis — and what is compared to it?",
  },
  {
    terms: ["volume"],
    mode: "mention",
    mentions: ["volume"],
    kind: "dropped-phrase",
    detail: "Volume is mentioned but no rule reads it.",
    question: "Volume compared against what — its own average, or a fixed figure?",
  },
  {
    terms: ["moving average", "ema", "sma", "20 ma", "50 ma", "200 ma"],
    mode: "mention",
    mentions: ["ema", "sma", "ma("],
    kind: "dropped-phrase",
    detail: "A moving average is mentioned but no rule reads one.",
    question: "Which moving average — type and period — and what is compared to it?",
  },
  {
    terms: ["atr", "average true range"],
    mode: "mention",
    mentions: ["atr"],
    kind: "dropped-phrase",
    detail: "ATR is mentioned but no rule reads it.",
    question: "ATR on what period, and as a multiple of what?",
  },

  /* --- things no arrangement of OHLCV produces --- */
  {
    terms: [
      "order block",
      "order blocks",
      "ob",
      "fair value gap",
      "fvg",
      "imbalance",
      "supply zone",
      "demand zone",
      "premium",
      "discount",
      "liquidity void",
      "breaker",
      "mitigation block",
    ],
    mode: "never",
    kind: "unmeasurable-term",
    detail:
      "This condition cannot currently be reliably backtested because where the zone sits depends on how it is drawn, and two traders reading the same chart place it differently.",
    question: "How should %s be defined?",
    options: [
      "A rejection from a specific high or low",
      "A close back inside a stated range",
      "The high or low of a named candle",
      "A custom rule you write yourself",
    ],
  },
  {
    terms: [
      "market structure shift",
      "structure shift",
      "mss",
      "break of structure",
      "bos",
      "change of character",
      "choch",
    ],
    mode: "never",
    kind: "unmeasurable-term",
    detail:
      "This condition is subjective and needs to be defined before it can be reliably backtested.",
    question: "How should %s be defined?",
    // The spec lists these four against this exact term. Kept in its order and its
    // wording rather than paraphrased — they are the readings the product promised.
    options: [
      "A candle closes beyond the previous swing",
      "The level breaks by a minimum number of points",
      "The level breaks by a percentage",
      "A custom rule you write yourself",
    ],
  },
  {
    terms: ["trend", "trending", "uptrend", "downtrend", "bias"],
    mode: "never",
    kind: "unmeasurable-term",
    detail:
      "This condition is subjective and needs to be defined before it can be reliably backtested: trend is a judgement until it is stated as a measurement.",
    question: "How should %s be defined?",
    options: [
      "Price above or below a stated moving average",
      "A run of higher lows, or lower highs, over a stated number of bars",
      "A percentage move from a stated reference point",
      "A custom rule you write yourself",
    ],
  },
  /*
   * Split off from trend, because it is not the same problem and the same answers do
   * not fit it.
   *
   * A trader who writes "in line with the higher timeframe" is not being vague — they
   * know precisely which chart they mean. The obstacle is on this side: a run compiles
   * against one series of bars, so a rule about a different timeframe has nowhere to
   * be evaluated. Telling them the condition is "subjective" would be false, and
   * offering them three ways to define a trend answers a question they did not ask.
   *
   * So the options here are the two ways out of a structural limit rather than
   * definitions: restate the condition on the timeframe being tested, or test the
   * strategy on the higher one. Both change what gets measured, which is the part
   * worth saying out loud.
   */
  {
    terms: ["higher timeframe", "higher time frame", "htf", "multi timeframe", "multi-timeframe"],
    mode: "never",
    kind: "unmeasurable-term",
    detail:
      "A backtest compiles against one series of bars, so a condition on a second timeframe cannot be evaluated and is left out of the run.",
    question: "How should %s be handled?",
    options: [
      "Restate the condition using levels available on the timeframe being tested — the previous day high or low, or a moving average",
      "Run the backtest on the higher timeframe instead, and accept the coarser entries",
      "Leave it out and read the result as looser than how you trade",
    ],
  },
  {
    terms: ["news", "economic calendar", "nfp", "cpi", "fomc", "data release", "red folder"],
    mode: "never",
    kind: "unmeasurable-term",
    detail: "The bars carry no calendar, so a news filter cannot be applied to a backtest.",
    question:
      "Should the backtest simply run without this filter, and the result be read as looser than how you trade?",
  },
  {
    terms: [
      "order flow",
      "delta",
      "footprint",
      "volume profile",
      "depth",
      "smart money",
      "institutional",
      "sentiment",
      "correlation",
      "dxy",
    ],
    mode: "never",
    kind: "unmeasurable-term",
    detail: "This needs a data feed the backtest does not have.",
    question: "Is there something in price alone that stands in for it here?",
  },
  {
    terms: ["retest", "retests", "reject", "rejects", "rejection", "touch", "touches", "taps"],
    mode: "never",
    kind: "unmeasurable-term",
    detail:
      "This condition is subjective and needs to be defined before it can be reliably backtested: the engine has no retest or rejection operator, so what counts as a touch, and how long afterwards a return still counts, are both choices it has not been given.",
    question: "How should %s be defined?",
    options: [
      "Price comes within a stated distance of the level",
      "A candle wicks through the level and closes back",
      "Price returns to the level within a stated number of bars",
      "A custom rule you write yourself",
    ],
  },
  {
    terms: ["confluence", "confirmation", "setup looks", "a to b", "textbook"],
    mode: "never",
    kind: "vague-term",
    detail: "This describes a state of mind about the chart rather than a condition on it.",
    question: "Which two or three specific things have to be true at once?",
  },
  {
    terms: [
      "strong",
      "strongly",
      "weak",
      "clean",
      "cleanly",
      "obvious",
      "decent",
      "healthy",
      "aggressive",
      "significant",
      "major",
      "key",
      "ideal",
      "proper",
      "nice",
      "looks",
      "feels",
      "seems",
    ],
    mode: "never",
    kind: "vague-term",
    detail:
      "This condition is subjective and needs to be defined before it can be reliably backtested — a qualifier is standing where a threshold belongs, so the rule cannot be tested the same way twice.",
    question: "How should %s be defined, as a number?",
  },
  {
    terms: ["early", "quickly", "soon", "a bit", "slightly", "roughly", "around", "near", "some"],
    mode: "never",
    kind: "vague-term",
    detail: "This is a sense of degree with no measurement behind it.",
    question: "How much, in price, pips, R or bars?",
  },
];

/* -------------------------------------------------------------------------- */
/* Text helpers                                                                */
/* -------------------------------------------------------------------------- */

const escapeRegex = (raw: string) => raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The text as the trader wrote it, where it uses a phrase as a phrase.
 *
 * Returns the matched substring rather than a boolean so that a finding can quote
 * them rather than this file's spelling of the term. The vocabulary below is written
 * in lowercase, and a panel that answers "Enter at the OB" with a finding about "ob"
 * reads like a machine correcting their capitalisation instead of asking a question.
 *
 * Word-bounded and whitespace-flexible, because the same term arrives as "order
 * block", "order  block" and "Order Block". Bounded matters more than it looks:
 * without it "ob" matches inside "obvious" and "above", and every strategy in the
 * app is suddenly full of order blocks.
 */
function matchOf(text: string, phrase: string): string | null {
  const pattern = phrase.split(/\s+/).map(escapeRegex).join("\\s+");
  return new RegExp(`\\b${pattern}\\b`, "i").exec(text)?.[0] ?? null;
}

/** Whether the text uses a phrase as a phrase, when the matched text is not needed. */
function mentions(text: string, phrase: string): boolean {
  return matchOf(text, phrase) !== null;
}

/**
 * Every condition restated as one lowercase string, for "did any rule mention this".
 *
 * A rule written as prose contributes its sentence, and has to. This string answers one
 * question — did the trader address this in their rules at all — and for a written rule the
 * sentence *is* the rule, while `subject` and `value` are usually empty. Leaving it out made
 * the `no-stop` finding fire at a trader who had written "my stop goes under the last swing
 * low" as an exit rule: the check reads this string for the stop vocabulary, found an empty
 * triple, and told them nothing in their strategy said where the idea was wrong while that
 * rule sat on screen in their own words.
 *
 * Note what this does and does not reach. It is a vocabulary match, so a stop described
 * without any of those words — "close under the previous swing low" — still does not clear
 * the warning from prose alone. That is the intended conservative direction: the finding is a
 * question, not an accusation, and asking it of a trader who did state a stop obliquely costs
 * less than staying quiet for one who stated none. A `risk`-category condition clears it
 * outright, which is the escape hatch for a stop expressed as structure rather than words.
 *
 * It also feeds the `mention` mode's "the description says X but no rule reads it" guard,
 * and suppressing that one on prose is the right reading rather than a side effect: the rule
 * is already reported, once, as an `untestable-rule` carrying the engine's own reason and the
 * id of the row it came from. Reporting the same gap a second time under a vaguer heading
 * would count it twice in the clarity denominator and score the strategy down for one thing
 * the trader can only fix once.
 */
const conditionText = (conditions: StrategyCondition[]) =>
  conditions
    .map((c) => [c.text ?? "", c.subject, c.value].filter((part) => part !== "").join(" "))
    .join(" | ")
    .toLowerCase();

/** Comparison words that are meaningless without a number beside them. */
const COMPARISONS = [
  "above",
  "below",
  "over",
  "under",
  "greater than",
  "less than",
  "more than",
  "at least",
  "at most",
];

/**
 * Clauses of the description, split where a trader would draw breath.
 *
 * Used for the missing-threshold check, which has to be local: "RSI above 70 and
 * volume above average" contains a number, so a whole-text check would pass it and
 * miss that the second comparison has none.
 */
function clausesOf(text: string): string[] {
  return text
    .split(/[,;.\n]|\b(?:and|then|with|while|plus|also|but|or)\b/i)
    .map((part) => part.trim())
    .filter((part) => /[a-z]/i.test(part));
}

/* -------------------------------------------------------------------------- */
/* Detection                                                                   */
/* -------------------------------------------------------------------------- */

/** Instrument spellings a trader uses for the symbols the app names differently. */
const INSTRUMENT_ALIASES: Record<string, string[]> = {
  "EUR/USD": ["eurusd", "eur usd", "euro dollar", "fiber"],
  "GBP/USD": ["gbpusd", "gbp usd", "cable", "pound dollar"],
  "USD/JPY": ["usdjpy", "usd jpy", "dollar yen"],
  "XAU/USD": ["xauusd", "xau usd", "gold"],
  "BTC/USD": ["btcusd", "btc usd", "bitcoin"],
  "ETH/USD": ["ethusd", "eth usd", "ether", "ethereum"],
  US100: ["us100", "nas100", "nasdaq", "ustec", "nq"],
};

/** Whether the description names the instrument the draft claims. */
function describesInstrument(text: string, symbol: string): boolean {
  const bare = symbol.replace(/[^A-Za-z0-9]/g, "");
  const candidates = [symbol, bare, ...(INSTRUMENT_ALIASES[symbol] ?? [])];
  // The base currency alone counts: "buy EUR when…" is about EUR/USD and it would be
  // pedantic to call the instrument assumed.
  const base = symbol.includes("/") ? symbol.split("/")[0] : undefined;
  if (base) candidates.push(base);
  return candidates.some((candidate) => mentions(text, candidate));
}

/** Timeframe spellings, mapped to the code the draft carries. */
const TIMEFRAME_WORDS: Record<Timeframe, string[]> = {
  M1: ["m1", "1 min", "1 minute", "one minute"],
  M5: ["m5", "5 min", "5 minute", "five minute"],
  M15: ["m15", "15 min", "15 minute", "fifteen minute"],
  M30: ["m30", "30 min", "30 minute", "half hour"],
  H1: ["h1", "1 h", "1 hour", "hourly", "one hour", "60 min"],
  H4: ["h4", "4 h", "4 hour", "four hour"],
  D1: ["d1", "daily", "1 day", "day chart"],
  W1: ["w1", "weekly", "1 week"],
};

/**
 * Read a strategy sketch and say what cannot be tested.
 *
 * Order of the findings is deliberate: the one blocking finding first if there is
 * one, then the parsed rules the engine rejected, then the trader's own words, then
 * the absences. A trader reading top to bottom meets the thing that stops the
 * backtest before the things that merely narrow it.
 */
export function detectAmbiguity(sketch: StrategySketch): AmbiguityReport {
  const findings: AmbiguityFinding[] = [];
  const text = sketch.description ?? "";
  const cache = new SeriesCache(probeBars());
  const instrument = sketch.instruments[0];

  const entry = compileRules(sketch.entryConditions, cache, instrument ? { instrument } : {});
  const exit = compileRules(sketch.exitConditions, cache, instrument ? { instrument } : {});

  const testableRules =
    entry.groups.reduce((n, group) => n + group.length, 0) +
    exit.groups.reduce((n, group) => n + group.length, 0);
  const statedRules = sketch.entryConditions.length + sketch.exitConditions.length;

  /* --- blocking: nothing testable to enter on --- */
  if (entry.groups.length === 0) {
    findings.push({
      kind: "no-entry",
      subject: sketch.entryConditions.length === 0 ? "No entry rules" : "No testable entry rule",
      detail:
        sketch.entryConditions.length === 0
          ? "Nothing in the description became an entry condition, so there is no signal to test."
          : "Every entry condition was one the engine cannot measure, so a backtest would either take every bar or none.",
      question: "What is the one thing on the chart that has to happen for you to enter?",
      severity: "blocking",
    });
  }

  /* --- parsed rules the engine rejected --- */
  const skippedLabels: string[] = [];
  for (const skipped of [...entry.skipped, ...exit.skipped]) {
    // Guarded because the guard below tests containment both ways, and every string
    // contains the empty one — a single blank label would suppress every term finding in
    // the report. `compileRules` cannot produce one today (the operator token is always
    // present), but a label is a display string assembled from stored data, and the cost
    // of being wrong about that is silence rather than noise.
    const label = skipped.label.trim().toLowerCase();
    if (label !== "") skippedLabels.push(label);
    findings.push({
      kind: "untestable-rule",
      subject: skipped.label,
      detail: skipped.reason,
      // The spec's phrasing for a rule that cannot be measured. Asking how it should
      // be *defined* rather than whether a substitute exists assumes the trader knows
      // their own rule and only has to say it in numbers, which they usually can.
      question: `How should "${skipped.label}" be defined?`,
      severity: "warning",
      conditionId: skipped.id,
    });
  }

  /* --- the trader's own words --- */
  const stated = conditionText([...sketch.entryConditions, ...sketch.exitConditions]);
  const usedOperators = new Set<ConditionOperator>(
    [...sketch.entryConditions, ...sketch.exitConditions].map((c) => c.operator),
  );

  const reportedSubjects: string[] = [];
  for (const check of TERM_CHECKS) {
    // `reduce` rather than `find`, because the matched text is what gets quoted back
    // and `find` would only hand back the vocabulary entry that matched.
    const hit = check.terms.reduce<string | null>(
      (found, term) => found ?? matchOf(text, term),
      null,
    );
    if (!hit) continue;

    // Already reported as a rule the engine rejected. Both findings are about the
    // same gap, and the rule-level one is the better of the two: it carries the
    // condition id, so the panel can point at the row it came from, and its reason
    // is the engine's own words rather than this file's guess at them. Saying it
    // twice would also count it twice in the clarity denominator, scoring a
    // strategy down for one gap the trader can only fix once.
    //
    // Containment in both directions, for the same reason the guard below it checks
    // both ways. The two strings come from different places — `hit` is lifted out of
    // the description, the label out of the rule — and neither reliably contains the
    // other. A one-directional test was survivable while every label was a built
    // triple, since "order block present" does contain "order block". It stopped
    // being survivable once a rule could be a sentence the trader typed: "I only take
    // these at order blocks" as the rule and "order block" in the description are the
    // same gap, and neither string is a substring of the other, so the finding
    // appeared twice — once quoting their rule, once quoting their description.
    // `mentions` rather than `String.includes`, now that a label can be a whole sentence the
    // trader typed. Raw containment over prose suppresses on a coincidence: the "ob" entry in
    // the order-block vocabulary is inside "problem", "job" and "October", so a rule reading
    // "I skip the October runs" would silently cancel the order-block finding.
    //
    // One direction only, and deliberately. The gap is "this rule and this term are the same
    // thing", which shows up as the rule's wording containing the term — "I only take these at
    // order blocks" contains "order block". The other direction, a term containing the rule's
    // wording, is not that: it means the trader's rule is a short fragment of a longer and
    // different term, and treating it as a duplicate suppresses a real finding. A rule reading
    // "moving average" would cancel the separate MACD question for "moving average convergence
    // divergence" — two gaps, one silently dropped.
    const lowered = hit.toLowerCase();
    if (skippedLabels.some((label) => mentions(label, lowered))) continue;

    // The same guard applied across the table, not just against rejected rules.
    //
    // Two entries can legitimately share vocabulary — "bias" sits in the trend list
    // and "daily bias" would sit just as naturally in the higher-timeframe one — and
    // when both match the trader sees one phrase from their description reported
    // twice, under two headings, counted twice in the clarity denominator. That is
    // the same double-count as above arriving through a different door, and it is a
    // door that opens every time somebody adds a term. Checking containment both
    // ways catches the overlap whichever entry happens to be the more specific.
    if (
      reportedSubjects.some((subject) => mentions(subject, lowered) || mentions(lowered, subject))
    ) {
      continue;
    }

    if (check.mode === "operator") {
      if ((check.operators ?? []).some((op) => usedOperators.has(op))) continue;
    } else if (check.mode === "mention") {
      // Word-bounded for the same reason as the label guard above: `stated` now carries the
      // trader's sentences, not just catalog triples, so the needle "sma" matched inside
      // "smart" — and "smart money" is itself a term in this table, so a rule mentioning it
      // cancelled the moving-average finding.
      const needles = check.mentions ?? check.terms;
      if (needles.some((needle) => mentions(stated, needle))) continue;
    }

    findings.push({
      kind: check.kind,
      subject: hit,
      detail: check.detail,
      question: check.question.replace("%s", `"${hit}"`),
      severity: "warning",
      // Spread rather than `options: check.options`, because
      // `exactOptionalPropertyTypes` is on: an explicit `undefined` is not the same
      // as an absent key, and the field is documented as absent where the term has
      // no conventional shortlist.
      ...(check.options ? { options: check.options } : {}),
    });
    reportedSubjects.push(lowered);
  }

  /* --- clock times: the engine has no clock-time filter or exit --- */
  const clock = /\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:1[0-2]|0?[1-9])\s?(?:am|pm)\b/i.exec(text);
  if (clock && !reportedSubjects.some((s) => s === clock[0].toLowerCase())) {
    findings.push({
      kind: "unsupported-time-rule",
      subject: clock[0],
      detail:
        "A rule at a clock time cannot be tested: the engine has no time-of-day filter or exit. Its only clock-based exit is flat at the end of the UTC day, which you can choose in the exit step.",
      question: `Should "${clock[0]}" be left out of the test, or kept knowing it is not tested?`,
      severity: "warning",
    });
    reportedSubjects.push(clock[0].toLowerCase());
  }

  /* --- comparisons with nothing to compare against --- */
  for (const clause of clausesOf(text)) {
    const comparison = COMPARISONS.find((word) => mentions(clause, word));
    if (!comparison) continue;
    if (/\d/.test(clause)) continue;
    // "above average" and "above the previous day high" compare against a level the
    // engine can locate, so the missing number is not missing at all.
    if (/\b(average|mean|high|low|open|close|ma|ema|sma|vwap|level)\b/i.test(clause)) continue;
    findings.push({
      kind: "missing-threshold",
      subject: clause,
      detail: `"${comparison}" is stated with no value or level on the other side of it.`,
      question: `${comparison.charAt(0).toUpperCase() + comparison.slice(1)} what, exactly?`,
      severity: "warning",
    });
  }

  /* --- values the draft states that the description never did --- */
  if (instrument && text && !describesInstrument(text, instrument)) {
    findings.push({
      kind: "assumed-instrument",
      subject: instrument,
      detail:
        `The description does not name an instrument, so the draft was filled in with ` +
        `${instrument}. Every figure a backtest reports would be from that market.`,
      question: "Which instrument, or instruments, is this strategy for?",
      severity: "warning",
    });
  }

  if (text && !(TIMEFRAME_WORDS[sketch.timeframe] ?? []).some((word) => mentions(text, word))) {
    findings.push({
      kind: "assumed-timeframe",
      subject: sketch.timeframe,
      detail:
        `The description does not say which chart this is, so the draft was filled in with ` +
        `${sketch.timeframe}. The same rules on a different timeframe are a different strategy.`,
      question: "Which timeframe do you take this on?",
      severity: "warning",
    });
  }

  /* --- absences --- */
  if (sketch.exitConditions.length === 0) {
    findings.push({
      kind: "no-exit",
      subject: "No exit rules",
      detail:
        "Nothing says where the trade ends, so a backtest has to supply an exit of its own — " +
        "and the exit decides most of the result.",
      question: "Where do you take profit, and what invalidates the trade?",
      severity: "warning",
    });
  }

  /*
   * Only asked of a trader who wrote something.
   *
   * The finding reads "nothing in the description says where the idea is wrong", and
   * a strategy assembled by clicking condition rows has no description to say it in —
   * so on those the warning is unanswerable, and it sits on screen with nothing the
   * trader can do to clear it. `no-exit` already covers the same ground for them.
   *
   * A `risk` condition counts as a stated stop even when the word never appears. A
   * trader who wrote "close below the previous swing low" has said exactly where the
   * idea is wrong, and demanding the word "stop" on top of that is asking them to
   * repeat themselves to satisfy a keyword.
   */
  // One vocabulary for both places it can be said. Testing the description against five words
  // and the rules against only "stop" would mean a trader who wrote "invalidation below the
  // swing low" as a rule is told they stated no stop, while the same sentence in the
  // description clears it — the warning would depend on which box the words went in.
  const STOP_WORDS = ["stop", "stop loss", "sl", "invalidation", "risk"];
  const statesStop =
    STOP_WORDS.some((word) => mentions(text, word) || mentions(stated, word)) ||
    [...sketch.entryConditions, ...sketch.exitConditions].some((c) => c.category === "risk");
  if (text.trim() !== "" && !statesStop) {
    findings.push({
      kind: "no-stop",
      subject: "No stop stated",
      detail: "Nothing in the description says where the idea is wrong.",
      question: "Where does price have to go for this trade to be wrong?",
      severity: "warning",
    });
  }

  /* --- score --- */
  const untestedStatements = findings.filter(
    (f) =>
      f.kind === "untestable-rule" ||
      f.kind === "unmeasurable-term" ||
      f.kind === "vague-term" ||
      f.kind === "missing-threshold" ||
      f.kind === "dropped-phrase",
  ).length;
  const denominator = testableRules + untestedStatements;
  const clarityScore = denominator === 0 ? 0 : Math.round((testableRules / denominator) * 100);

  return {
    findings,
    testableRules,
    statedRules,
    clarityScore,
    backtestable: entry.groups.length > 0,
  };
}

/**
 * A word for a clarity score, for the headline beside the number.
 *
 * Bands rather than a bare percentage because "68%" invites a trader to read it as a
 * grade to improve, and the useful reading is coarser than that: either the strategy
 * is mostly being tested, or a meaningful part of it is not.
 */
export function clarityLabel(score: number): string {
  if (score >= 90) return "Fully testable";
  if (score >= 70) return "Mostly testable";
  if (score >= 40) return "Partly testable";
  return "Largely untested";
}
