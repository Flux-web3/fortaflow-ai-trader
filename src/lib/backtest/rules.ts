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
  atr,
  bollinger,
  ema,
  macd,
  previousDayLevels,
  rollingHigh,
  rollingLow,
  rsi,
  sma,
  type BollingerBands,
  type MacdSeries,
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
  const stated = `${subject} ${operator.replace(/_/g, " ")} ${value}`.trim();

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
    const compiled = compileCondition(condition, cache, options);
    if ("reason" in compiled) {
      skipped.push({
        id: condition.id,
        label:
          `${condition.subject} ${condition.operator.replace(/_/g, " ")} ${condition.value}`.trim(),
        reason: compiled.reason,
      });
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
