/**
 * Turning a strategy's conditions into something that can be tested on a bar.
 *
 * A StrategyCondition is three strings and an operator: subject "RSI(14)", operator
 * "below", value "30". This file resolves each side into a number-per-bar and each
 * operator into a comparison, so the replay loop can ask "did this fire on bar 4,812?"
 *
 * THE RULE THAT MATTERS MOST HERE
 * Some conditions cannot be computed from price data. "Order block present on the
 * 4-hour", "no red news within the hour", "trend on higher timeframe is bullish" —
 * real rules, genuinely part of how the trader trades, and not derivable from a
 * single stream of OHLCV bars. There are three things this code could do with one:
 *
 *   treat it as true   → the backtest takes trades the strategy would have filtered
 *                        out, and reports a win rate for a strategy nobody trades.
 *   treat it as false  → zero trades, which reads as a broken app rather than a
 *                        limitation, so the trader retypes the rule and tries again.
 *   skip it and say so → the backtest is looser than the real strategy, and the
 *                        result says exactly which rules were not applied.
 *
 * The third is what happens. It is the only one where the number the trader sees
 * comes with the information needed to judge it. Golden Path #2 in the product spec
 * puts it as "the system never silently invents a rule" — a rule quietly assumed
 * true is invented just as much as one made up from nothing.
 *
 * Nothing in this file imports from outside src/lib/types — no Supabase, no DOM, no
 * fetch. The engine has to run in a browser tab today and in a job worker later.
 */

import type { Session, SkippedCondition, StrategyCondition } from "../types";
import {
  adx,
  atr,
  bollinger,
  ema,
  macd,
  previousDayLevels,
  rollingHigh,
  rollingLow,
  rsi,
  sma,
  stochastic,
  vwap,
  type AdxSeries,
  type BollingerBands,
  type MacdSeries,
  type StochasticSeries,
} from "./indicators";

/** The bars a run is evaluated against, in the column layout the engine uses. */
export interface Bars {
  time: number[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

/**
 * Cached indicator series for one set of bars.
 *
 * Conditions reference the same indicator repeatedly — three rules mentioning
 * EMA(200) is normal — and each one is a full pass over up to 12,000 bars. Computing
 * per reference instead of per series is the difference between a backtest that
 * returns instantly and one that visibly hangs the tab.
 */
export class SeriesCache {
  private readonly cache = new Map<string, number[]>();
  private readonly macdCache = new Map<string, MacdSeries>();
  private readonly bollingerCache = new Map<string, BollingerBands>();
  private readonly adxCache = new Map<string, AdxSeries>();
  private readonly stochasticCache = new Map<string, StochasticSeries>();
  private prevDay: { prevHigh: number[]; prevLow: number[] } | null = null;

  /**
   * @param pipSize The instrument's pip increment, needed wherever a rule states a
   *   distance in pips rather than in price. Held here rather than passed through
   *   every call because it belongs to the same "what are we testing" context the
   *   bars do.
   */
  constructor(
    readonly bars: Bars,
    readonly pipSize = 0.0001,
  ) {}

  private memo(key: string, build: () => number[]): number[] {
    const hit = this.cache.get(key);
    if (hit) return hit;
    const built = build();
    this.cache.set(key, built);
    return built;
  }

  sma(period: number, source: number[] = this.bars.close, tag = "c") {
    return this.memo(`sma:${period}:${tag}`, () => sma(source, period));
  }
  ema(period: number) {
    return this.memo(`ema:${period}`, () => ema(this.bars.close, period));
  }
  rsi(period: number) {
    return this.memo(`rsi:${period}`, () => rsi(this.bars.close, period));
  }
  atr(period: number) {
    return this.memo(`atr:${period}`, () =>
      atr(this.bars.high, this.bars.low, this.bars.close, period),
    );
  }
  macd(fast = 12, slow = 26, signal = 9) {
    const key = `macd:${fast}:${slow}:${signal}`;
    const hit = this.macdCache.get(key);
    if (hit) return hit;
    const built = macd(this.bars.close, fast, slow, signal);
    this.macdCache.set(key, built);
    return built;
  }
  bollinger(period = 20, multiplier = 2) {
    const key = `bb:${period}:${multiplier}`;
    const hit = this.bollingerCache.get(key);
    if (hit) return hit;
    const built = bollinger(this.bars.close, period, multiplier);
    this.bollingerCache.set(key, built);
    return built;
  }
  /**
   * ADX and the stochastic each return a struct of lines rather than one series, so
   * they get their own Map instead of going through `memo` — `memo` is typed to
   * `number[]` and caching `.adx` alone would recompute +DI and -DI for a rule that
   * mentions both, which is the exact per-reference recompute this class exists to
   * stop. Keyed on the full parameter tuple for the same reason `macd` is: "ADX(14)"
   * and "ADX(20)" are different series and a period-blind key would hand back the
   * first one asked for.
   */
  adx(period = 14) {
    const key = `adx:${period}`;
    const hit = this.adxCache.get(key);
    if (hit) return hit;
    const built = adx(this.bars.high, this.bars.low, this.bars.close, period);
    this.adxCache.set(key, built);
    return built;
  }
  stochastic(kPeriod = 14, kSmoothing = 3, dPeriod = 3) {
    const key = `stoch:${kPeriod}:${kSmoothing}:${dPeriod}`;
    const hit = this.stochasticCache.get(key);
    if (hit) return hit;
    const built = stochastic(
      this.bars.high,
      this.bars.low,
      this.bars.close,
      kPeriod,
      kSmoothing,
      dPeriod,
    );
    this.stochasticCache.set(key, built);
    return built;
  }
  /**
   * VWAP takes no parameters — it is anchored to the session, not to a lookback — so
   * the memo key is the bare name. There is deliberately nothing to key on: adding a
   * period here would imply a rolling window this series does not have.
   */
  vwap() {
    return this.memo("vwap", () =>
      vwap(this.bars.time, this.bars.high, this.bars.low, this.bars.close, this.bars.volume),
    );
  }
  rollingHigh(period: number) {
    return this.memo(`rh:${period}`, () => rollingHigh(this.bars.high, period));
  }
  rollingLow(period: number) {
    return this.memo(`rl:${period}`, () => rollingLow(this.bars.low, period));
  }
  previousDay() {
    this.prevDay ??= previousDayLevels(this.bars.time, this.bars.high, this.bars.low);
    return this.prevDay;
  }
}

/* -------------------------------------------------------------------------- */
/* Sessions                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Session windows in UTC hours, as [startHour, endHour) — wrapping past midnight
 * where the end is smaller than the start.
 *
 * These are the real, overlapping windows. London and New York genuinely share
 * 13:00–17:00 UTC, and that overlap is the most liquid stretch of the day, so a
 * trader who says "London session" at 14:00 is not wrong. `inSession` honours the
 * overlap; `primarySession` does not, and the difference is deliberate — see below.
 *
 * Fixed UTC, with no daylight-saving adjustment. Real session boundaries shift by an
 * hour twice a year in each hemisphere, so bars within an hour of a boundary can be
 * attributed to the neighbouring session for part of the year. Modelling four
 * different DST calendars to fix an hour-wide edge would add more places to be
 * wrong than it removes.
 */
const SESSION_HOURS: Record<Session, [number, number]> = {
  Sydney: [21, 6],
  Asia: [0, 9],
  London: [7, 16],
  "New York": [12, 21],
};

/** Whether a bar falls inside a session, overlaps included. */
export function inSession(timeMs: number, session: Session): boolean {
  const hour = new Date(timeMs).getUTCHours();
  const [start, end] = SESSION_HOURS[session];
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * The one session a bar gets labelled with, for the session breakdown.
 *
 * A trade has to be attributed to exactly one session or the breakdown's percentages
 * do not add up, so these windows are contiguous and non-overlapping even though the
 * real ones are not. Where London and New York overlap the bar goes to New York,
 * because that is the side whose participants are arriving rather than leaving.
 */
export function primarySession(timeMs: number): Session {
  const hour = new Date(timeMs).getUTCHours();
  if (hour >= 22 || hour < 7) return "Asia";
  if (hour < 13) return "London";
  if (hour < 21) return "New York";
  return "Sydney";
}

const SESSION_ALIASES: Record<string, Session> = {
  asia: "Asia",
  asian: "Asia",
  tokyo: "Asia",
  japan: "Asia",
  london: "London",
  europe: "London",
  european: "London",
  eu: "London",
  "new york": "New York",
  newyork: "New York",
  ny: "New York",
  us: "New York",
  usa: "New York",
  america: "New York",
  sydney: "Sydney",
  pacific: "Sydney",
};

/** Longest first, so "new york" is tried before the "ny" and "us" abbreviations. */
const SESSION_ALIAS_KEYS = Object.keys(SESSION_ALIASES).sort((a, b) => b.length - a.length);

/**
 * Read a session name out of whatever the condition says.
 *
 * The value is rarely just "London". The builder writes the window alongside it —
 * "London (07:00–10:00 UTC)" — and a trader typing it themselves might write "London
 * session" or "LDN open". So an exact alias is tried first and a whole-word search
 * second. Word boundaries matter: without them "us" matches inside "UTC" and every
 * session in the app becomes New York.
 */
const parseSession = (raw: string): Session | null => {
  const text = raw.trim().toLowerCase();
  const direct = SESSION_ALIASES[text.replace(/\s+session$/, "")];
  if (direct) return direct;
  for (const alias of SESSION_ALIAS_KEYS) {
    if (new RegExp(`\\b${alias}\\b`).test(text)) return SESSION_ALIASES[alias]!;
  }
  return null;
};

/* -------------------------------------------------------------------------- */
/* Candle shapes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Structure patterns that are genuinely computable from OHLC.
 *
 * A deliberately short list. These are the ones with a definition everyone agrees
 * on, so implementing them is transcription rather than interpretation. Patterns
 * whose definition depends on context the bars do not carry — order blocks, fair
 * value gaps, market structure shifts — are not here and end up in the skipped list
 * instead, which is the honest outcome.
 */
const SHAPES: Record<string, (b: Bars, i: number) => boolean> = {
  "bullish candle": (b, i) => b.close[i]! > b.open[i]!,
  "bearish candle": (b, i) => b.close[i]! < b.open[i]!,

  "bullish engulfing": (b, i) =>
    i > 0 &&
    b.close[i - 1]! < b.open[i - 1]! &&
    b.close[i]! > b.open[i]! &&
    b.close[i]! >= b.open[i - 1]! &&
    b.open[i]! <= b.close[i - 1]!,
  "bearish engulfing": (b, i) =>
    i > 0 &&
    b.close[i - 1]! > b.open[i - 1]! &&
    b.close[i]! < b.open[i]! &&
    b.close[i]! <= b.open[i - 1]! &&
    b.open[i]! >= b.close[i - 1]!,

  "inside bar": (b, i) => i > 0 && b.high[i]! <= b.high[i - 1]! && b.low[i]! >= b.low[i - 1]!,
  "outside bar": (b, i) => i > 0 && b.high[i]! > b.high[i - 1]! && b.low[i]! < b.low[i - 1]!,

  // A pin bar is defined by proportion, not by absolute size: the wick has to be at
  // least twice the body and the body has to sit in the far third of the range.
  hammer: (b, i) => {
    const body = Math.abs(b.close[i]! - b.open[i]!);
    const lower = Math.min(b.open[i]!, b.close[i]!) - b.low[i]!;
    const upper = b.high[i]! - Math.max(b.open[i]!, b.close[i]!);
    return lower > body * 2 && upper < body;
  },
  "shooting star": (b, i) => {
    const body = Math.abs(b.close[i]! - b.open[i]!);
    const lower = Math.min(b.open[i]!, b.close[i]!) - b.low[i]!;
    const upper = b.high[i]! - Math.max(b.open[i]!, b.close[i]!);
    return upper > body * 2 && lower < body;
  },

  "higher high": (b, i) => i > 0 && b.high[i]! > b.high[i - 1]!,
  "higher low": (b, i) => i > 0 && b.low[i]! > b.low[i - 1]!,
  "lower high": (b, i) => i > 0 && b.high[i]! < b.high[i - 1]!,
  "lower low": (b, i) => i > 0 && b.low[i]! < b.low[i - 1]!,
};

const SHAPE_ALIASES: Record<string, string> = {
  "pin bar": "hammer",
  "bullish pin bar": "hammer",
  "bearish pin bar": "shooting star",
  "hammer candle": "hammer",
  doji: "inside bar",
  "engulfing candle": "bullish engulfing",
  "bullish engulfing candle": "bullish engulfing",
  "bearish engulfing candle": "bearish engulfing",
  hh: "higher high",
  hl: "higher low",
  lh: "lower high",
  ll: "lower low",
};

/** The candle-shape names the engine evaluates, for registries that must not drift from it. */
export const SHAPE_NAMES: readonly string[] = Object.freeze(Object.keys(SHAPES));
/** Accepted alternative spellings and the shape each resolves to. */
export const SHAPE_ALIAS_TARGETS: Readonly<Record<string, string>> = Object.freeze({
  ...SHAPE_ALIASES,
});

const resolveShape = (raw: string): ((b: Bars, i: number) => boolean) | null => {
  const key = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return SHAPES[key] ?? SHAPES[SHAPE_ALIASES[key] ?? ""] ?? null;
};

/* -------------------------------------------------------------------------- */
/* Operands                                                                    */
/* -------------------------------------------------------------------------- */

/** One side of a comparison, resolved to a value per bar. */
interface Operand {
  at: (i: number) => number;
  label: string;
  /** True when this is a fixed number, which changes how `within` is read. */
  constant: boolean;
  /**
   * Set only on operands that are a level with a side price sits under or over: a
   * swing high, the previous day's low, the upper Bollinger band. `sweeps` cannot be
   * defined without it and `breaks` needs it to know which way a break points.
   *
   * Resolved here, where the series is chosen, instead of by matching /high|low/
   * against the raw text at the comparison. The text is the wrong place to ask:
   * "BB upper" and "PDL" name a side without either word in them, and "20-bar high"
   * only looks readable until the same rule arrives as "resistance".
   */
  levelSide?: "high" | "low";
}

const constant = (value: number, label: string): Operand => ({
  at: () => value,
  label,
  constant: true,
});

const series = (values: number[], label: string): Operand => ({
  at: (i) => values[i] ?? NaN,
  label,
  constant: false,
});

/** A series that is also a level — the same as `series` plus the side price is on. */
const levelSeries = (values: number[], label: string, side: "high" | "low"): Operand => ({
  at: (i) => values[i] ?? NaN,
  label,
  constant: false,
  levelSide: side,
});

const DEFAULT_SWING_LOOKBACK = 20;
const DEFAULT_VOLUME_PERIOD = 20;

/**
 * Resolve one side of a condition into a value per bar, or null if it cannot be.
 *
 * Written as an ordered cascade rather than a lookup table because the input is
 * whatever a trader (or the strategy parser) typed. "20 EMA", "EMA(20)", "EMA 20"
 * and "ema20" all have to land on the same series, and no table survives that.
 */
function resolveOperand(raw: string, cache: SeriesCache): Operand | null {
  const text = raw.trim();
  if (!text) return null;
  const key = text.toLowerCase().replace(/\s+/g, " ");
  const bars = cache.bars;

  // A bare number, with a percent sign tolerated. "RSI above 70%" is a common way
  // of writing it and the 70 is what was meant either way — RSI is already a
  // percentage, so dividing by 100 here would compare it against 0.7.
  const numeric = /^([+-]?\d+(?:\.\d+)?)\s*%?$/.exec(key);
  if (numeric) return constant(Number(numeric[1]), text);

  // A multiple of ATR: "1.5x ATR", "2 ATR(14)", "1.5 * ATR".
  const atrMultiple = /^(\d+(?:\.\d+)?)\s*[x*]?\s*atr\s*\(?(\d+)?\)?$/.exec(key);
  if (atrMultiple) {
    const values = cache.atr(Number(atrMultiple[2] ?? 14));
    const mult = Number(atrMultiple[1]);
    return { at: (i) => (values[i] ?? NaN) * mult, label: text, constant: false };
  }

  // MACD and its two derived lines, each a series in its own right. Read separately
  // so "MACD crosses above signal" resolves both sides here and the generic crossover
  // operator does the comparison — the same path EMA-vs-EMA already takes. Optional
  // "(12,26,9)" parameters; a bare "MACD" is the line, "signal"/"histogram" the rest.
  const macdMatch =
    /^macd(?:\s*\(?\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)?)?(?:\s*(signal(?:\s*line)?|line|histogram|hist))?$/.exec(
      key,
    );
  if (macdMatch) {
    const fast = Number(macdMatch[1] ?? 12);
    const slow = Number(macdMatch[2] ?? 26);
    const sig = Number(macdMatch[3] ?? 9);
    const params = macdMatch[1] ? `(${fast},${slow},${sig})` : "";
    const part = macdMatch[4] ?? "";
    const m = cache.macd(fast, slow, sig);
    if (/^signal/.test(part)) return series(m.signal, `MACD signal${params}`);
    if (/^hist/.test(part)) return series(m.histogram, `MACD histogram${params}`);
    return series(m.macd, `MACD${params}`);
  }
  // "signal" or "signal line" on its own is the MACD signal — the only signal line
  // this app draws, and the right-hand side "MACD crosses above signal" needs.
  if (/^signal(?:\s*line)?$/.test(key)) return series(cache.macd().signal, "MACD signal");

  // The two derived Bollinger readings: bandwidth and %B. Both are numbers about the
  // envelope rather than a price inside it, which is why they are read here and not as
  // a fourth "side" of the block below.
  //
  // PLACED IMMEDIATELY BEFORE `bbMatch` ON PURPOSE. That regex is fully anchored, so
  // "bollinger bandwidth" does not in fact reach its side group and would fall through
  // — but that is a property of a regex someone may widen later, not a guarantee. A
  // side group grown to include `width` would silently capture these strings and route
  // them to the middle band: a rule reading "bandwidth below 2" would then be tested
  // as "basis below 2", compare a price against an oscillator threshold, never fire,
  // and report a strategy that took no trades rather than one that was mis-tested.
  // Precedence by position cannot be widened out from under this branch.
  //
  // UNITS ARE THE THING TO GET RIGHT HERE, and they differ between the two:
  //   bandwidth is (upper - lower) / middle * 100 — a PERCENT of the basis, so a
  //     squeeze threshold a trader types as "bandwidth below 2" means 2%, and the
  //     series is already on that scale. No scaling is applied.
  //   percentB is on 0-1, where 0 is the lower band, 0.5 the basis and 1 the upper.
  //     NOT 0-100. "%B above 1" is the idiomatic "closed outside the upper band" and
  //     works as typed; "%B above 80" is a trader thinking in stochastic units and
  //     will never fire. Rescaling to 0-100 to rescue that spelling would break the
  //     first, far more common one, so the convention follows the indicator's own
  //     definition and the label names the series plainly so the mismatch is visible
  //     in the restated rule rather than hidden in a run that never traded.
  //
  // Both are unsided: neither is a price level, so `sweeps`/`breaks` decline them for
  // the same reason they decline the basis.
  //
  // The bare spellings are restricted to the unambiguous ones. "bandwidth", "band
  // width", "%b", "percent b" and "percent-b" name this indicator on their own; a bare
  // "width" does not — it could as easily be a spread or a range — so it is only
  // accepted with a "bb"/"bollinger" prefix in front of it. Resolving a word that
  // vague would be inventing a rule, which is the one thing this file will not do.
  const bbDerived =
    /^(?:(?:bb|bollinger(?:\s*bands?)?)\s*(?:\(?\s*(\d+)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)?\s*)?(band\s*width|width|%\s*b|percent[- ]?b)|(band\s*width|%\s*b|percent[- ]?b))$/.exec(
      key,
    );
  if (bbDerived) {
    const period = Number(bbDerived[1] ?? 20);
    const mult = Number(bbDerived[2] ?? 2);
    // Group 3 is the prefixed form, group 4 the bare one; exactly one of them matched.
    const part = bbDerived[3] ?? bbDerived[4] ?? "";
    const b = cache.bollinger(period, mult);
    const suffix = `(${period}, ${mult}σ)`;
    if (/^(?:band\s*width|width)$/.test(part)) {
      return series(b.bandwidth, `Bollinger bandwidth ${suffix}`);
    }
    return series(b.percentB, `Bollinger %B ${suffix}`);
  }

  // Bollinger Bands: upper, middle (basis) or lower. "BB upper", "bollinger lower",
  // "upper band", "bollinger(20,2) upper". A bare "bollinger" is the middle band,
  // which is what "price crosses the bollinger" conventionally means.
  const bbMatch =
    /^(?:bb|bollinger(?:\s*bands?)?)(?:\s*\(?\s*(\d+)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)?)?(?:\s*(upper|top|middle|mid|basis|lower|bottom))?$/.exec(
      key,
    );
  const bbAlt = bbMatch
    ? null
    : /^(upper|top|middle|mid|basis|lower|bottom)\s*(?:bollinger\s*)?band$/.exec(key);
  if (bbMatch || bbAlt) {
    const period = Number(bbMatch?.[1] ?? 20);
    const mult = Number(bbMatch?.[2] ?? 2);
    const side = bbMatch?.[3] ?? bbAlt?.[1] ?? "middle";
    const b = cache.bollinger(period, mult);
    const suffix = `(${period}, ${mult}σ)`;
    if (/^(upper|top)$/.test(side))
      return levelSeries(b.upper, `Bollinger upper ${suffix}`, "high");
    if (/^(lower|bottom)$/.test(side))
      return levelSeries(b.lower, `Bollinger lower ${suffix}`, "low");
    // The basis is deliberately unsided. It is a mean, not a boundary, and price sits
    // on both sides of it by construction — so "sweeps the bollinger" has no meaning
    // to guess at and is reported as unrunnable rather than resolved to one band.
    return series(b.middle, `Bollinger middle ${suffix}`);
  }

  // ADX and the two directional indicators it is built from.
  //
  // WHY THIS IS ITS OWN BRANCH RATHER THAN `adx` ADDED TO THE SHARED
  // `forward`/`reversed` REGEX BELOW. That regex earns its keep by ending in one
  // shared tail: every name it matches is a single `number[]` identified by one period,
  // so the block can dispatch on the name and hand back `series(...)`. ADX is not that
  // shape. `cache.adx()` returns an AdxSeries of three lines, so it would need a
  // special case inside the shared block picking `.adx` off the struct — and +DI/-DI
  // need a sign or a word ("+", "-", "plus", "minus") that the shared regex has no
  // group for, so they would need a second branch regardless. Folding ADX in would
  // split one indicator's handling across two places to save nothing.
  //
  // The reversed "14 adx" spelling is supported for parity with "20 EMA"; the reversed
  // DI spellings deliberately are not. The separator in `reversed` is `[- ]?`, so
  // "20-DI" reads as "period 20 of DI" with the hyphen eaten as punctuation and no side
  // left in the string — indistinguishable from "-DI at period 20", which is the
  // opposite line half the time. A subject that could mean either is left unresolved
  // and reported rather than guessed; "-DI(20)" and "minus DI 20" both say it without
  // the ambiguity.
  const adxMatch =
    /^(adx|\+\s*di|di\s*\+|plus\s*di|-\s*di|di\s*-|minus\s*di)\s*\(?\s*(\d+)?\s*\)?$/.exec(key);
  const adxReversed = adxMatch ? null : /^(\d+)\s*[- ]?\s*adx$/.exec(key);
  if (adxMatch || adxReversed) {
    const name = adxMatch?.[1] ?? "adx";
    const period = Number(adxMatch?.[2] ?? adxReversed?.[1] ?? 14);
    const d = cache.adx(period);
    // None of the three is a price level — they live on a 0-100 scale of their own — so
    // all three are unsided and the level operators decline them, as with the basis.
    if (/\+|plus/.test(name)) return series(d.plusDi, `+DI(${period})`);
    if (/-|minus/.test(name)) return series(d.minusDi, `-DI(${period})`);
    return series(d.adx, `ADX(${period})`);
  }

  // The stochastic oscillator, %K and %D.
  //
  // A BARE "STOCHASTIC" IS %K, NOT A DEFAULT PICKED FOR CONVENIENCE. "Stochastic above
  // 80" is a statement about where the close sits in the recent range, which is %K;
  // resolving it to %D would test a 3-bar average of that instead, firing later and
  // less often than the rule the trader wrote — a plausible-looking equity curve for a
  // strategy that was never run. %D is only used when the text asks for it.
  //
  // "fast stochastic" means kSmoothing = 1: the raw %K with no smoothing pass, which is
  // what "fast" names in every charting package. It is handled rather than ignored
  // because the fast and slow lines cross their thresholds on different bars, and the
  // label carries the periods actually used — `Stochastic %K(14,1,3)` — so the restated
  // rule on the results screen says which of the two was tested instead of printing an
  // unqualified "Stochastic" that reads as the default.
  //
  // Explicit parameters win over the speed word: "fast stoch(14,3,3)" is a trader
  // typing the numbers, and the numbers are less likely to be a habit than the adjective.
  const stochMatch =
    /^(?:(slow|fast)\s*)?stoch(?:astic)?(?:\s*oscillator)?(?:\s*\(?\s*(\d+)(?:\s*,\s*(\d+))?(?:\s*,\s*(\d+))?\s*\)?)?(?:\s*%?\s*(k|d))?$/.exec(
      key,
    );
  // "%K" and "%D" on their own, which is how they are labelled on a chart. Safe to read
  // as a subject: the bare-number branch at the top of this cascade requires a leading
  // digit, so a string starting with "%" cannot have been taken as the constant 0.
  const stochLine = stochMatch ? null : /^%\s*(k|d)$/.exec(key);
  if (stochMatch || stochLine) {
    const kPeriod = Number(stochMatch?.[2] ?? 14);
    const kSmoothing = Number(stochMatch?.[3] ?? (stochMatch?.[1] === "fast" ? 1 : 3));
    const dPeriod = Number(stochMatch?.[4] ?? 3);
    const line = stochMatch?.[5] ?? stochLine?.[1] ?? "k";
    const s = cache.stochastic(kPeriod, kSmoothing, dPeriod);
    const suffix = `(${kPeriod},${kSmoothing},${dPeriod})`;
    if (line === "d") return series(s.d, `Stochastic %D${suffix}`);
    return series(s.k, `Stochastic %K${suffix}`);
  }

  // Session VWAP. The label says "session" even where the rule did not, because the
  // series resets at UTC midnight: a reader of the restated rule needs to know they are
  // looking at a day's running mean and not a rolling one, and "daily VWAP" and "VWAP"
  // are the same series here whichever way it was typed.
  //
  // `series`, not `levelSeries`, following the Bollinger basis above for the same
  // reason: VWAP is a mean, not a boundary. Price sits on both sides of it by
  // construction, so a sweep of it has no side to define — `low < vwap && close > vwap`
  // is satisfied by ordinary trade around the average, not by a failed break — and
  // `breaks` has no direction to point. Left unsided, those two operators decline it
  // and say so, instead of resolving it to a side this code chose.
  if (
    /^(?:(?:session|daily|intraday|today'?s)\s*)?vwap$/.test(key) ||
    /^(?:(?:session|daily|intraday)\s*)?volume[- ]?weighted\s*average\s*price$/.test(key)
  ) {
    return series(cache.vwap(), "Session VWAP");
  }

  // Indicators, in either order: "RSI(14)", "EMA 200", "20 EMA", "50 SMA".
  const forward = /^(rsi|ema|sma|ma|atr)\s*\(?\s*(\d+)?\s*\)?$/.exec(key);
  const reversed = forward ? null : /^(\d+)\s*[- ]?\s*(rsi|ema|sma|ma|atr)$/.exec(key);
  const indicator: [string, string | undefined] | null = forward
    ? [forward[1]!, forward[2]]
    : reversed
      ? [reversed[2]!, reversed[1]]
      : null;
  if (indicator) {
    const [name, periodText] = indicator;
    const period = Number(periodText ?? (name === "rsi" || name === "atr" ? 14 : 20));
    if (name === "rsi") return series(cache.rsi(period), `RSI(${period})`);
    if (name === "atr") return series(cache.atr(period), `ATR(${period})`);
    if (name === "ema") return series(cache.ema(period), `EMA(${period})`);
    return series(cache.sma(period), `SMA(${period})`);
  }

  // Volume, and its own moving average. Checked before the plain price refs because
  // "volume" would otherwise fall through to nothing.
  if (/^(volume|vol)$/.test(key)) return series(bars.volume, "Volume");
  const volumeMa =
    /^(?:average|avg|mean)\s*volume$|^volume\s*(?:ma|sma|average)\s*\(?(\d+)?\)?$/.exec(key);
  if (volumeMa) {
    const period = Number(volumeMa[1] ?? DEFAULT_VOLUME_PERIOD);
    return series(cache.sma(period, bars.volume, "v"), `Average volume (${period})`);
  }

  // Current bar price references.
  if (/^(price|close|closing price|candle close|current price|market price)$/.test(key)) {
    return series(bars.close, "Close");
  }
  if (/^(open|candle open|opening price)$/.test(key)) return series(bars.open, "Open");
  if (/^(high|candle high|bar high)$/.test(key)) return series(bars.high, "High");
  if (/^(low|candle low|bar low)$/.test(key)) return series(bars.low, "Low");

  // Previous bar. Shifted by one index rather than by time, which is right here:
  // "the previous candle" means the one before on this chart, gaps included.
  const prevBar = /^(?:previous|prior|last)\s*(?:candle|bar)\s*(high|low|close|open)$/.exec(key);
  if (prevBar) {
    const which = prevBar[1] as "high" | "low" | "close" | "open";
    const source = { high: bars.high, low: bars.low, close: bars.close, open: bars.open }[which];
    const at = (i: number) => (i > 0 ? source[i - 1]! : NaN);
    // A previous high or low is a level with a side; a previous close or open is just
    // a price to compare against, so it gets no side and level operators skip it.
    return which === "high" || which === "low"
      ? { at, label: text, constant: false, levelSide: which }
      : { at, label: text, constant: false };
  }

  // Previous day's range, which is a calendar lookup rather than an offset.
  if (/^(?:previous|prior|prev)\s*day(?:'?s)?\s*high$|^pdh$|^yesterday'?s?\s*high$/.test(key)) {
    return levelSeries(cache.previousDay().prevHigh, "Previous day high", "high");
  }
  if (/^(?:previous|prior|prev)\s*day(?:'?s)?\s*low$|^pdl$|^yesterday'?s?\s*low$/.test(key)) {
    return levelSeries(cache.previousDay().prevLow, "Previous day low", "low");
  }

  // Swing and range levels. A bare "recent high" or "swing high" gets a 20-bar
  // lookback, which is a choice rather than a definition — so the label says the
  // number, and it shows up in the restated rule the result displays.
  const level =
    /^(?:(\d+)[- ]?(?:period|bar|candle)?\s*)?(?:recent|swing|local|prior)?\s*(high|low|resistance|support)$/.exec(
      key,
    );
  if (level) {
    const period = Number(level[1] ?? DEFAULT_SWING_LOOKBACK);
    const wantsHigh = level[2] === "high" || level[2] === "resistance";
    return levelSeries(
      wantsHigh ? cache.rollingHigh(period) : cache.rollingLow(period),
      `${period}-bar ${wantsHigh ? "high" : "low"}`,
      wantsHigh ? "high" : "low",
    );
  }

  return null;
}

/* -------------------------------------------------------------------------- */
/* Compilation                                                                 */
/* -------------------------------------------------------------------------- */

export interface CompiledCondition {
  id: string;
  /** The rule restated in the terms it was actually tested as. */
  label: string;
  test: (i: number) => boolean;
  /** +1 for an upward bias, -1 for downward, 0 for neither. Feeds direction inference. */
  bias: number;
}

/**
 * Re-exported so callers of this module do not have to reach into domain types for
 * the one shape compileRules produces. The definition lives in lib/types because the
 * skipped list is persisted with the backtest, not just used in memory.
 */
export type { SkippedCondition } from "../types";

export interface CompiledRules {
  /** OR-separated groups; every condition inside a group must hold. */
  groups: CompiledCondition[][];
  skipped: SkippedCondition[];
}

/** Context a condition may need that is not in the bars. */
export interface CompileOptions {
  /** The instrument this run is on, so "Instrument equals EUR/USD" can be judged. */
  instrument?: string;
  /**
   * Higher-timeframe series, keyed by timeframe (e.g. "D1"), for conditions that carry a
   * `timeframe`. Built by the engine from the execution bars (see `mtf.ts`).
   */
  contexts?: ReadonlyMap<string, TimeframeContextData>;
}

/** One higher timeframe, ready to evaluate on: its own bars, completeness and alignment. */
export interface TimeframeContextData {
  cache: SeriesCache;
  /** Per HTF bar: built from every expected execution bar and already closed. */
  complete: readonly boolean[];
  /** Per HTF bar: the instant it closes and becomes known. */
  closeTime: readonly number[];
  /** Execution index -> visible HTF index for a given completed-bar offset (-1 = none). */
  asOf: (offset: number) => Int32Array;
}

/**
 * A condition evaluated on a higher timeframe and read on the execution clock.
 *
 * The inner test runs on the HTF series at HTF index j, where j is the latest HTF bar that
 * had closed by the execution bar's close (minus the offset). An incomplete HTF bar is
 * never read: the rule is false on that bar rather than computed from partial data.
 */
function compileOnContext(
  condition: StrategyCondition,
  options: CompileOptions,
): CompiledCondition | { reason: string } {
  const tf = condition.timeframe!;
  const ctx = options.contexts?.get(tf);
  if (!ctx) {
    return {
      reason: `${tf} bars were not available to this run, so this higher-timeframe rule was not applied.`,
    };
  }
  const { timeframe: _tf, offset: _offset, ...base } = condition;
  const inner = compileCondition(base, ctx.cache, {
    ...(options.instrument ? { instrument: options.instrument } : {}),
  });
  if ("reason" in inner) return inner;
  const offset = condition.offset ?? 0;
  const map = ctx.asOf(offset);
  return {
    ...inner,
    label: `${inner.label} [${tf}, completed bars${offset ? `, ${offset} back` : ""}]`,
    test: (i) => {
      const j = map[i] ?? -1;
      return j >= 0 && ctx.complete[j] === true && inner.test(j);
    },
  };
}

const NEAR = 1e-9;

/** "EUR/USD", "eurusd" and "EUR-USD" are the same instrument to a trader. */
const normaliseSymbol = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Build the test for one condition.
 *
 * Returns null when the condition is not computable from bars, which is a normal
 * outcome rather than an error — the caller records it and carries on.
 */
function compileCondition(
  condition: StrategyCondition,
  cache: SeriesCache,
  options: CompileOptions,
): CompiledCondition | { reason: string } {
  const { category, subject, operator, value } = condition;
  const bars = cache.bars;
  // Every reason this function returns quotes the rule back at the trader, and for a rule
  // they typed as a sentence the only quotation they will recognise is the sentence. The
  // triple on a written row is a best-effort structuring and is frequently empty, so
  // assembling one here would produce reasons like `" is not a value this engine can
  // measure"` — true, useless, and unrecognisable as the rule it is about.
  const written = condition.text?.trim();
  const stated = written ?? `${subject} ${operator.replace(/_/g, " ")} ${value}`.trim();

  // A rule written in words, with no structured reading attached: recorded, reported, and
  // not tested.
  //
  // This is the honest half of letting traders write "wait for the London open to settle
  // before entering" as a rule in the first place. The engine reads price bars; it does not
  // read English, and there is no amount of string matching here that would turn a sentence
  // into a test without guessing at what it means. Guessing is the failure mode this whole
  // file exists to avoid — a rule assumed true is invented, and a strategy backtested with
  // an invented rule reports a win rate for a strategy nobody trades.
  //
  // So it takes the same road as "no red news within the hour" has always taken: it lands in
  // `skipped`, the results screen names it among the rules that were not applied, and the
  // trader judges the number knowing which of their rules the number does and does not
  // include. Declining is deliberately not the same as dropping — the rule stays in the
  // strategy, in their words, and stays visible in every report.
  //
  // The escape hatch is the triple. A written row that also carries a complete
  // subject/value pair is asserting that the pair is the testable reading of the sentence,
  // and it falls through to the ordinary path below and runs. Refusing it would loosen the
  // backtest by throwing away a test the engine can genuinely perform, which is the same
  // kind of silent inaccuracy in the other direction.
  //
  // Keyed off `text` being present rather than non-blank, so that a row emptied back to
  // nothing is still recognised as a written row and reported as blank, rather than falling
  // through and being reported as `"" is not a value this engine can measure`.
  if (condition.text !== undefined && (subject.trim() === "" || value.trim() === "")) {
    if (!written) {
      return {
        reason:
          `This rule is blank — nothing was typed in it and no indicator rule was set — so ` +
          `there was nothing to test. Write it in words or delete the row.`,
      };
    }
    return {
      reason:
        `"${written}" is written in your own words, so it was not tested — the engine reads ` +
        `price bars and cannot judge a rule from its wording. Everything else still ran. ` +
        `Add an indicator rule under it if you want it applied.`,
    };
  }

  // "Instrument equals EUR/USD" is not a test on the bars — it is a statement about
  // which bars to use, and the run config already decided that. When it agrees with
  // the strategy the condition is true on every bar; when it does not, the trader has
  // deliberately pointed this strategy at a different market, and the run config wins.
  // Either way the rule is reported rather than quietly dropped.
  if (category === "instrument" || /^(instrument|symbol|pair|market)$/i.test(subject.trim())) {
    const wanted = value.trim();
    const running = options.instrument?.trim();
    if (!wanted || !running) {
      return { reason: `"${stated}" needs an instrument to compare against.` };
    }
    if (normaliseSymbol(wanted) !== normaliseSymbol(running)) {
      return {
        reason:
          `This strategy is written for ${wanted}, but the run is on ${running}, so the ` +
          `instrument rule was not applied. The rest of the rules were tested on ${running}.`,
      };
    }
    return {
      id: condition.id,
      label: `Instrument is ${running}`,
      test: () => true,
      bias: 0,
    };
  }

  // Session filters are their own thing: the subject is not a price series and the
  // comparison is set membership, not a number.
  if (category === "session" || /^session$/i.test(subject.trim())) {
    const wanted = parseSession(value) ?? parseSession(subject);
    if (!wanted) return { reason: `"${value}" is not a session this app knows.` };
    return {
      id: condition.id,
      label: `Session is ${wanted}`,
      test: (i) => inSession(bars.time[i]!, wanted),
      bias: 0,
    };
  }

  // Candle shapes and named structure patterns, which read as booleans.
  if (operator === "is_true" || category === "structure" || category === "confirmation") {
    const shape = resolveShape(subject) ?? resolveShape(value);
    if (shape) {
      const bias = /bullish|hammer|higher/i.test(subject + value)
        ? 1
        : /bearish|shooting|lower/i.test(subject + value)
          ? -1
          : 0;
      return {
        id: condition.id,
        label: stated,
        test: (i) => shape(bars, i),
        bias,
      };
    }
    if (operator === "is_true") {
      return {
        reason: `"${subject}" is not something that can be read off price bars.`,
      };
    }
  }

  const left = resolveOperand(subject, cache);
  if (!left) {
    return { reason: `"${subject}" is not a value this engine can measure from price data.` };
  }

  // `within` takes either a tolerance ("within 10 pips of the level") or a range
  // ("within 40-60"), so its right-hand side is parsed separately.
  if (operator === "within") {
    const range = /^(-?\d+(?:\.\d+)?)\s*(?:-|–|to|and)\s*(-?\d+(?:\.\d+)?)$/.exec(value.trim());
    if (range) {
      const lo = Math.min(Number(range[1]), Number(range[2]));
      const hi = Math.max(Number(range[1]), Number(range[2]));
      return {
        id: condition.id,
        label: `${left.label} between ${lo} and ${hi}`,
        test: (i) => {
          const v = left.at(i);
          return v >= lo && v <= hi;
        },
        bias: 0,
      };
    }
    const tolerance = /^(?:within\s*)?(\d+(?:\.\d+)?)\s*(pips?|points?)?\s*(?:of\s+(.+))?$/.exec(
      value.trim().toLowerCase(),
    );
    if (tolerance?.[3]) {
      const target = resolveOperand(tolerance[3], cache);
      if (!target) return { reason: `"${tolerance[3]}" is not a level this engine can locate.` };
      // "within 10 pips" and "within 0.0010" both appear, and they mean the same
      // distance only after scaling by the instrument's pip size — which is why the
      // cache carries it. Without the unit word the number is taken as raw price,
      // because that is the only reading that cannot be off by a factor of 10,000.
      const stated = Number(tolerance[1]);
      const width = tolerance[2] ? stated * cache.pipSize : stated;
      return {
        id: condition.id,
        label: `${left.label} within ${stated}${tolerance[2] ? " pips" : ""} of ${target.label}`,
        test: (i) => Math.abs(left.at(i) - target.at(i)) <= width,
        bias: 0,
      };
    }
    return { reason: `"within ${value}" is not a range this engine can read.` };
  }

  const right = resolveOperand(value, cache);
  if (!right) {
    return { reason: `"${value}" is not a value this engine can measure from price data.` };
  }

  const label = `${left.label} ${operator.replace(/_/g, " ")} ${right.label}`;

  switch (operator) {
    case "above":
      return { id: condition.id, label, bias: 1, test: (i) => left.at(i) > right.at(i) };

    case "below":
      return { id: condition.id, label, bias: -1, test: (i) => left.at(i) < right.at(i) };

    case "equals":
      // Exact float equality never fires on prices, so this is a proximity test. The
      // tolerance scales with the value so it means the same thing on EUR/USD at
      // 1.08 and on the Nasdaq at 20,000.
      return {
        id: condition.id,
        label,
        bias: 0,
        test: (i) => {
          const a = left.at(i);
          const b = right.at(i);
          return Math.abs(a - b) <= Math.max(NEAR, Math.abs(b) * 1e-5);
        },
      };

    case "crosses_above":
      return {
        id: condition.id,
        label,
        bias: 1,
        test: (i) => i > 0 && left.at(i - 1) <= right.at(i - 1) && left.at(i) > right.at(i),
      };

    case "crosses_below":
      return {
        id: condition.id,
        label,
        bias: -1,
        test: (i) => i > 0 && left.at(i - 1) >= right.at(i - 1) && left.at(i) < right.at(i),
      };

    case "breaks": {
      // A break points the way the level does: through a high is up, through a low is
      // down. The side comes from the operand that produced the series — see
      // `Operand.levelSide` for why it is not read off the text here.
      const side = right.levelSide;
      if (side !== undefined) {
        const up = side === "high";
        return {
          id: condition.id,
          label,
          bias: up ? 1 : -1,
          test: (i) => {
            if (i < 1) return false;
            const prev = left.at(i - 1);
            const now = left.at(i);
            const level = right.at(i);
            const prevLevel = right.at(i - 1);
            return up ? prev <= prevLevel && now > level : prev >= prevLevel && now < level;
          },
        };
      }
      // No side: a number the trader typed, a moving average, the Bollinger basis.
      // Direction genuinely is undecidable from the level, so the test stays a cross
      // in either direction and the bias stays neutral rather than being invented.
      // Neutral means the rule filters but does not vote on long or short.
      return {
        id: condition.id,
        label,
        bias: 0,
        test: (i) => {
          if (i < 1) return false;
          const prev = left.at(i - 1);
          const now = left.at(i);
          const level = right.at(i);
          const prevLevel = right.at(i - 1);
          return (prev <= prevLevel && now > level) || (prev >= prevLevel && now < level);
        },
      };
    }

    case "sweeps": {
      // The actual definition, not a cross: price pushes through the level intrabar
      // and closes back on the side it came from. That is what makes a sweep a
      // failed break rather than a break, and it needs the wick, so it reads the
      // bar's own high and low rather than the subject series.
      //
      // Which side is not a default this code may pick. Testing an upper band for a
      // low sweep fires on a clean break and hold above it — the opposite event — and
      // reports a strategy that was never run. So an unsided level is declined.
      const side = right.levelSide;
      if (side === undefined) {
        return {
          reason:
            `"${stated}" cannot be tested: ${right.label} is not a level with a side, and a ` +
            `sweep is defined by closing back under a high or back over a low. Name the side ` +
            `— a swing high or low, the previous day's high or low, or an outer Bollinger band.`,
        };
      }
      const overHigh = side === "high";
      return {
        id: condition.id,
        label,
        // A swept high traps buyers and resolves down; a swept low traps sellers and
        // resolves up. So the bias is the opposite of the level's side.
        bias: overHigh ? -1 : 1,
        test: (i) => {
          const level = right.at(i);
          if (!Number.isFinite(level)) return false;
          return overHigh
            ? bars.high[i]! > level && bars.close[i]! < level
            : bars.low[i]! < level && bars.close[i]! > level;
        },
      };
    }
  }
}

/**
 * Compile a condition list into OR-separated AND-groups.
 *
 * Grouping follows the `join` field the builder UI writes: "IF" opens the first
 * group, "AND" extends the current one, "OR" starts a new one. So
 * `IF a, AND b, OR c, AND d` is `(a AND b) OR (c AND d)` — which is how the list
 * reads top to bottom, and how the UI indents it.
 *
 * A group whose every condition was skipped is dropped rather than kept as an empty
 * group, because an empty AND-group is vacuously true and would signal on every
 * single bar.
 */
export function compileRules(
  conditions: StrategyCondition[],
  cache: SeriesCache,
  options: CompileOptions = {},
): CompiledRules {
  const groups: CompiledCondition[][] = [];
  const skipped: SkippedCondition[] = [];
  let current: CompiledCondition[] | null = null;
  let started = false;

  for (const condition of conditions) {
    if (!started || condition.join === "OR") {
      current = [];
      groups.push(current);
      started = true;
    }
    // Stored definitions and interpreter output are data, not types: a condition with a
    // missing category or an operator outside the vocabulary must be reported as a rule
    // that was not applied, never crash the builder or a run.
    const compiled: CompiledCondition | { reason: string } = (condition.timeframe
      ? compileOnContext(condition, options)
      : compileCondition(condition, cache, options)) ?? {
      reason: "This rule is not in a form the engine can read.",
    };
    if ("reason" in compiled) {
      // The label is what the results screen prints under "rules that were not applied", so
      // it has to be the rule as the trader knows it. For a written row that is the sentence
      // they typed; for a built row it is the triple, de-underscored — deliberately not run
      // through `OPERATOR_PHRASES`, because this file imports nothing outside `../types` so
      // that the engine can run in a job worker.
      //
      // A written row never falls back to its triple. The triple on one is a placeholder —
      // an empty subject, an empty value, and the neutral `is_true` operator the builder
      // parks there so the shape is valid — and joining it produces the label "is true",
      // which reads as a rule the trader never wrote and matches nothing on their screen.
      // An emptied row is named as empty instead, which is at least true and points at the
      // row to delete.
      const written = condition.text?.trim();
      const label =
        condition.text !== undefined
          ? (written ?? "") || "Empty rule"
          : `${condition.subject} ${condition.operator.replace(/_/g, " ")} ${condition.value}`.trim();
      skipped.push({ id: condition.id, label, reason: compiled.reason });
      continue;
    }
    current!.push(compiled);
  }

  return { groups: groups.filter((group) => group.length > 0), skipped };
}

/**
 * Which way a group of conditions points.
 *
 * The Strategy type carries no direction field, so it has to come from somewhere.
 * The engine tries the strategy's declared actions first and only falls back to this,
 * which sums the directional bias of the operators: crossing above is upward,
 * breaking a low is downward, an RSI range is neither. A group that nets to zero is
 * genuinely ambiguous and the caller says so rather than picking silently.
 */
export function inferDirection(group: CompiledCondition[]): 1 | -1 | 0 {
  const score = group.reduce((sum, condition) => sum + condition.bias, 0);
  return score > 0 ? 1 : score < 0 ? -1 : 0;
}
