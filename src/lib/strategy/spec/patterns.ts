/**
 * Pattern and price-action capability registry (AC-002.24).
 *
 * Two lists, kept apart on purpose:
 *
 *  - EXECUTABLE patterns. Each is a deterministic predicate the engine already evaluates on
 *    completed bars, with its exact definition written out. The ids are the engine's own
 *    candle-shape names (`SHAPE_NAMES` in rules.ts), so this list cannot claim a pattern the
 *    engine does not run; a test checks every entry compiles and behaves as described.
 *
 *  - CONCEPTS traders use that are NOT implemented as stated: market structure, demand or
 *    supply areas, structure shifts, retests, order blocks, fair value gaps. They are
 *    discretionary or have several competing definitions. Each one carries the focused
 *    question to ask and the executable building blocks that can express a precise
 *    version, if the trader confirms one. None is ever silently mapped to a predicate.
 */
import { SHAPE_ALIAS_TARGETS, SHAPE_NAMES } from "../../backtest/rules";

export type PatternId = string;

export interface ExecutablePattern {
  id: PatternId;
  label: string;
  /** The exact predicate, on one completed bar `i` of the stage's timeframe. */
  definition: string;
  /** +1 bullish, -1 bearish, 0 neutral. */
  bias: 1 | -1 | 0;
  /** Bars of history the predicate needs. */
  lookback: number;
}

const DEFINITIONS: Record<string, Omit<ExecutablePattern, "id">> = {
  "bullish candle": { label: "Bullish candle", definition: "close > open", bias: 1, lookback: 0 },
  "bearish candle": { label: "Bearish candle", definition: "close < open", bias: -1, lookback: 0 },
  "bullish engulfing": {
    label: "Bullish engulfing",
    definition:
      "previous bar bearish; this bar bullish; this close >= previous open and this open <= previous close",
    bias: 1,
    lookback: 1,
  },
  "bearish engulfing": {
    label: "Bearish engulfing",
    definition:
      "previous bar bullish; this bar bearish; this close <= previous open and this open >= previous close",
    bias: -1,
    lookback: 1,
  },
  "inside bar": {
    label: "Inside bar",
    definition: "high <= previous high and low >= previous low",
    bias: 0,
    lookback: 1,
  },
  "outside bar": {
    label: "Outside bar",
    definition: "high > previous high and low < previous low",
    bias: 0,
    lookback: 1,
  },
  hammer: {
    label: "Hammer (bullish pin bar)",
    definition: "lower wick > 2 x body and upper wick < body",
    bias: 1,
    lookback: 0,
  },
  "shooting star": {
    label: "Shooting star (bearish pin bar)",
    definition: "upper wick > 2 x body and lower wick < body",
    bias: -1,
    lookback: 0,
  },
  "higher high": {
    label: "Higher high (vs previous bar)",
    definition: "high > previous bar's high — a one-bar comparison, not swing structure",
    bias: 1,
    lookback: 1,
  },
  "higher low": {
    label: "Higher low (vs previous bar)",
    definition: "low > previous bar's low — a one-bar comparison, not swing structure",
    bias: 1,
    lookback: 1,
  },
  "lower high": {
    label: "Lower high (vs previous bar)",
    definition: "high < previous bar's high — a one-bar comparison, not swing structure",
    bias: -1,
    lookback: 1,
  },
  "lower low": {
    label: "Lower low (vs previous bar)",
    definition: "low < previous bar's low — a one-bar comparison, not swing structure",
    bias: -1,
    lookback: 1,
  },
};

/** Every executable candle pattern, in the engine's order. Throws if one is undocumented. */
export const EXECUTABLE_PATTERNS: readonly ExecutablePattern[] = Object.freeze(
  SHAPE_NAMES.map((id) => {
    const d = DEFINITIONS[id];
    if (!d) throw new Error(`Pattern "${id}" is evaluated by the engine but not documented.`);
    return { id, ...d };
  }),
);

/**
 * Engine aliases this registry does not repeat because the equivalence is not true.
 * "doji" resolves to "inside bar" in rules.ts (an existing engine behaviour kept for stored
 * strategies), but a doji is a small-bodied candle and an inside bar is a range relation:
 * offering one for the other would be inventing a definition. It is a concept instead.
 */
const UNTRUE_ALIASES = new Set(["doji"]);

export function findPattern(id: string): ExecutablePattern | undefined {
  const key = id.trim().toLowerCase();
  if (UNTRUE_ALIASES.has(key)) return undefined;
  return EXECUTABLE_PATTERNS.find((p) => p.id === (SHAPE_ALIAS_TARGETS[key] ?? key));
}

/** Level-based events that ARE executable through ordinary rules (not candle shapes). */
export const LEVEL_EVENTS = [
  "Price breaks the N-bar swing high / low (close crosses through the level)",
  "Price sweeps the N-bar swing high / low (wick through, close back inside)",
  "Price breaks or sweeps the previous day's high / low",
  "Price above / below / crosses an EMA or SMA",
] as const;

export interface Concept {
  id: string;
  /** Phrases that mean this concept (lower-case, matched as whole words). */
  aliases: string[];
  status: "unsupported" | "needs-definition";
  /** Why it is not executable as stated. */
  reason: string;
  /** The focused question to ask the trader. */
  question: string;
  /** Executable building blocks that can express a precise version, if confirmed. */
  options: string[];
}

export const CONCEPTS: readonly Concept[] = Object.freeze([
  {
    id: "market-structure",
    aliases: [
      "bullish market structure",
      "bearish market structure",
      "market structure",
      "bullish structure",
      "bearish structure",
      "uptrend structure",
      "downtrend structure",
    ],
    status: "needs-definition",
    reason:
      "Swing-based market structure (a sequence of confirmed swing highs and lows) is not implemented, and traders define it differently.",
    question:
      "What exactly makes the structure bullish (or bearish) for you? The engine can test a higher high and a higher low against the previous bar, price above a moving average, or price breaking the N-bar swing high. Which, and with what settings?",
    options: [
      "Higher high AND higher low (vs previous bar)",
      "Price above EMA(n)",
      "Price breaks the N-bar swing high",
    ],
  },
  {
    id: "structure-shift",
    aliases: [
      "structure shift",
      "market structure shift",
      "shift in structure",
      "break of structure",
      "bos",
      "mss",
      "choch",
      "change of character",
    ],
    status: "needs-definition",
    reason:
      "A structure shift needs a definition of which swing is broken; swing detection beyond an N-bar high/low is not implemented.",
    question:
      "For example, price closing through the 10-bar swing high on M15. Which level has to break for the structure shift, and how many bars define it?",
    options: ["Price breaks the N-bar swing high", "Price breaks the N-bar swing low"],
  },
  {
    id: "demand-supply-area",
    aliases: [
      "demand area",
      "demand zone",
      "supply area",
      "supply zone",
      "order block",
      "ob",
      "point of interest",
      "poi",
    ],
    status: "unsupported",
    reason:
      "Demand/supply areas and order blocks are discretionary zones; no zone detector is implemented.",
    question:
      "A drawn zone cannot be tested, but the previous day's high/low or the N-bar swing high/low can be used as the level. Which should define the area?",
    options: ["Previous day's low (demand) / high (supply)", "N-bar swing low / high"],
  },
  {
    id: "retest",
    aliases: ["retest", "re-test", "pullback to the level", "return to the level"],
    status: "needs-definition",
    reason:
      "A retest is a sequence (break, then return), which a single bar predicate cannot express.",
    question:
      "A retest can be an ordered confluence step after the break. What counts as the retest: price sweeping the broken level (wick through, close back), or another rule?",
    options: ["Ordered confluence: break of the level, then a sweep of the same level"],
  },
  {
    id: "fair-value-gap",
    aliases: ["fair value gap", "fvg", "imbalance", "liquidity void"],
    status: "unsupported",
    reason: "Gap/imbalance detection is not implemented.",
    question:
      "Fair value gaps are not supported yet. Do you want to continue without this condition, or replace it with a supported one?",
    options: [],
  },
  {
    id: "liquidity-sweep",
    aliases: ["liquidity sweep", "liquidity grab", "stop hunt", "sweep of liquidity"],
    status: "needs-definition",
    reason: "Executable only once the swept level is named.",
    question:
      "Which liquidity is swept: the previous day's high/low or the N-bar swing high/low (and N)?",
    options: ["Price sweeps the previous day's high/low", "Price sweeps the N-bar swing high/low"],
  },
  {
    id: "chart-pattern",
    aliases: [
      "double top",
      "double bottom",
      "head and shoulders",
      "flag",
      "pennant",
      "wedge",
      "triangle",
      "trendline",
      "trend line",
      "channel",
      "divergence",
    ],
    status: "unsupported",
    reason: "Chart-pattern, trendline and divergence detectors are not implemented.",
    question:
      "This pattern is not supported yet. Continue without it, or describe it with supported rules?",
    options: [],
  },
  {
    id: "doji",
    aliases: ["doji"],
    status: "needs-definition",
    reason: "No doji detector is implemented (a doji is not the same as an inside bar).",
    question:
      "A doji detector is not implemented. Would an inside bar (high and low within the previous bar's range) or another supported candle pattern express what you mean?",
    options: ["Inside bar"],
  },
  {
    id: "support-resistance",
    aliases: ["support", "resistance", "key level", "key levels"],
    status: "needs-definition",
    reason: "A drawn level is discretionary; a computed level is executable.",
    question:
      "Which computed level is the support/resistance: previous day's high/low, or the N-bar swing high/low?",
    options: ["Previous day's high/low", "N-bar swing high/low"],
  },
]);

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export type ConceptMatch =
  | { kind: "pattern"; pattern: ExecutablePattern; phrase: string; at?: number }
  | { kind: "concept"; concept: Concept; phrase: string; at?: number };

/** The normal form `findConcepts` matches in; positions it reports refer to it. */
export const normaliseText = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Every pattern or concept named in a piece of text, longest phrase first, so "bullish
 * engulfing" wins over "bullish" and "market structure shift" over "market structure".
 * Matching is whole-word; an unmatched phrase is simply not returned.
 */
export function findConcepts(text: string): ConceptMatch[] {
  const hay = ` ${norm(text)} `;
  const candidates: { phrase: string; match: ConceptMatch }[] = [];
  for (const p of EXECUTABLE_PATTERNS) {
    candidates.push({ phrase: p.id, match: { kind: "pattern", pattern: p, phrase: p.id } });
  }
  for (const [alias, target] of Object.entries(SHAPE_ALIAS_TARGETS)) {
    if (UNTRUE_ALIASES.has(alias)) continue;
    const p = findPattern(target);
    if (p && alias.length > 2)
      candidates.push({ phrase: alias, match: { kind: "pattern", pattern: p, phrase: alias } });
  }
  for (const c of CONCEPTS) {
    for (const a of c.aliases)
      candidates.push({ phrase: a, match: { kind: "concept", concept: c, phrase: a } });
  }
  candidates.sort((a, b) => b.phrase.length - a.phrase.length);
  const taken: [number, number][] = [];
  const out: ConceptMatch[] = [];
  for (const { phrase, match } of candidates) {
    const needle = ` ${norm(phrase)} `;
    let from = 0;
    for (;;) {
      const at = hay.indexOf(needle, from);
      if (at < 0) break;
      const span: [number, number] = [at, at + needle.length];
      from = at + 1;
      if (taken.some(([s, e]) => span[0] < e - 1 && span[1] - 1 > s)) continue;
      taken.push(span);
      // Position of the phrase in norm(text): the needle starts with the space before it.
      out.push({ ...match, at });
      break;
    }
  }
  return out;
}
