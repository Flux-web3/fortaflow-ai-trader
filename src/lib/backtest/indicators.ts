/**
 * Indicator series, for the backtest engine.
 *
 * Every function here takes the whole price history and returns one value per bar,
 * with NaN in the warm-up region where the indicator does not yet have enough data.
 * NaN rather than 0 or null on purpose: 0 is a legitimate RSI-adjacent value and
 * would silently satisfy "RSI below 30" for the first fourteen bars of every
 * backtest, and null would force a null check at every comparison site. NaN
 * compares false against everything, which is exactly the behaviour wanted — a
 * condition referencing an indicator that has not warmed up simply does not match.
 *
 * All of it is single-pass and incremental. A backtest evaluates conditions bar by
 * bar and would otherwise recompute a 200-period average two hundred times per bar;
 * these are computed once for the whole series before the replay loop starts.
 */

/** Simple moving average. */
export function sma(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period < 1) return out;

  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/**
 * Exponential moving average, seeded with the first `period` bars' SMA.
 *
 * Seeding matters more than it looks. Starting from the first close instead makes
 * the early series depend heavily on one arbitrary bar, and the difference persists
 * for several multiples of the period — long enough to change trade decisions in
 * the first months of a backtest window.
 */
export function ema(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (period < 1 || values.length < period) return out;

  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += values[i]!;
  let prev = seed / period;
  out[period - 1] = prev;

  for (let i = period; i < values.length; i += 1) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/**
 * Wilder's RSI — the one every charting package draws.
 *
 * Wilder smoothing, not a simple average of gains and losses. The simple version is
 * a common shortcut and it produces visibly different numbers: on a 14-period RSI
 * the two can sit 5–8 points apart in a trend, which straddles the 30 and 70 levels
 * strategies are usually written around. A backtest that disagrees with the chart
 * the trader wrote the rule against is worse than no backtest.
 */
export function rsi(values: number[], period = 14): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length <= period) return out;

  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = values[i]! - values[i - 1]!;
    if (change >= 0) gain += change;
    else loss -= change;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i]! - values[i - 1]!;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + up) / period;
    avgLoss = (avgLoss * (period - 1) + down) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/**
 * Average True Range, Wilder-smoothed.
 *
 * Load-bearing for the engine rather than just available to rules: when a strategy
 * does not state a stop distance in absolute terms, the stop is placed at a
 * multiple of ATR. That makes risk scale with the instrument and with the regime,
 * which is what stops a single fixed pip stop from being generous on gold and
 * suicidal on EUR/USD.
 */
export function atr(high: number[], low: number[], close: number[], period = 14): number[] {
  const n = close.length;
  const out = new Array<number>(n).fill(NaN);
  if (n <= period) return out;

  const trueRange = new Array<number>(n).fill(NaN);
  trueRange[0] = high[0]! - low[0]!;
  for (let i = 1; i < n; i += 1) {
    const prevClose = close[i - 1]!;
    trueRange[i] = Math.max(
      high[i]! - low[i]!,
      Math.abs(high[i]! - prevClose),
      Math.abs(low[i]! - prevClose),
    );
  }

  let sum = 0;
  for (let i = 1; i <= period; i += 1) sum += trueRange[i]!;
  let prev = sum / period;
  out[period] = prev;

  for (let i = period + 1; i < n; i += 1) {
    prev = (prev * (period - 1) + trueRange[i]!) / period;
    out[i] = prev;
  }
  return out;
}

/** The three series a MACD is read as. */
export interface MacdSeries {
  /** Fast EMA minus slow EMA. */
  macd: number[];
  /** EMA of the MACD line — what crossovers are measured against. */
  signal: number[];
  /** MACD minus signal: the histogram bars. */
  histogram: number[];
}

/**
 * MACD, with its signal line and histogram.
 *
 * The signal line is an EMA *of the MACD line*, and that is where the naive
 * implementation goes wrong. The MACD line is NaN throughout its own warm-up, and
 * `ema` seeds from the mean of its first `period` values — so feeding it a series
 * that starts with 25 NaNs poisons the seed and returns NaN for every bar to the end
 * of the history. Nothing errors; the strategy just never fires, and the trader is
 * left looking at a backtest with no trades and no explanation.
 *
 * So the signal EMA is computed over the valid stretch alone and written back at its
 * true offset. That also gives the right answer rather than merely a non-NaN one: the
 * signal warms up `signalPeriod` bars after the MACD line does, which is exactly
 * where a chart starts drawing it.
 */
export function macd(
  values: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
): MacdSeries {
  const n = values.length;
  const blank = () => new Array<number>(n).fill(NaN);
  const out: MacdSeries = { macd: blank(), signal: blank(), histogram: blank() };
  if (fastPeriod < 1 || slowPeriod < 1 || signalPeriod < 1) return out;

  const fast = ema(values, fastPeriod);
  const slow = ema(values, slowPeriod);

  // The first bar where both EMAs exist, found by looking rather than by assuming it
  // is max(fast, slow) - 1: the arithmetic is right only while the history is longer
  // than the slow period, and `ema` returns an all-NaN series when it is not.
  let firstValid = -1;
  for (let i = 0; i < n; i += 1) {
    const f = fast[i]!;
    const s = slow[i]!;
    if (Number.isNaN(f) || Number.isNaN(s)) continue;
    out.macd[i] = f - s;
    if (firstValid < 0) firstValid = i;
  }
  if (firstValid < 0) return out;

  const signal = ema(out.macd.slice(firstValid), signalPeriod);
  for (let i = 0; i < signal.length; i += 1) {
    const value = signal[i]!;
    if (Number.isNaN(value)) continue;
    const at = firstValid + i;
    out.signal[at] = value;
    out.histogram[at] = out.macd[at]! - value;
  }
  return out;
}

/** The three lines of a Bollinger Band. */
export interface BollingerBands {
  /** The `period` SMA the bands are drawn around. */
  middle: number[];
  /** Middle plus `multiplier` standard deviations. */
  upper: number[];
  /** Middle minus `multiplier` standard deviations. */
  lower: number[];
}

/**
 * Bollinger Bands: an SMA with a standard-deviation envelope.
 *
 * Population standard deviation — dividing by N, not by N-1. Statistically the
 * sample form is the defensible one, but every charting package a trader could have
 * written the rule against uses the population form, and on a 20-period band the two
 * differ by about 2.6% of the band width. That is enough to change whether a close
 * counted as outside the band, which is the entire content of the rule. Same reason
 * `rsi` above uses Wilder smoothing: agreeing with the chart beats being purer.
 */
export function bollinger(values: number[], period = 20, multiplier = 2): BollingerBands {
  const n = values.length;
  const blank = () => new Array<number>(n).fill(NaN);
  const out: BollingerBands = { middle: blank(), upper: blank(), lower: blank() };
  if (period < 1) return out;

  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i += 1) {
    const value = values[i]!;
    sum += value;
    sumSq += value * value;
    if (i >= period) {
      const dropped = values[i - period]!;
      sum -= dropped;
      sumSq -= dropped * dropped;
    }
    if (i < period - 1) continue;

    const mean = sum / period;
    // Clamped at zero because the two terms are both large and nearly equal — on a
    // window of near-identical closes their difference is made of rounding error, and
    // a variance of -1e-12 would hand Math.sqrt a NaN for a band that is simply flat.
    const variance = Math.max(0, sumSq / period - mean * mean);
    const spread = multiplier * Math.sqrt(variance);
    out.middle[i] = mean;
    out.upper[i] = mean + spread;
    out.lower[i] = mean - spread;
  }
  return out;
}

/**
 * Highest high over the previous `period` bars, excluding the current one.
 *
 * Exclusive on purpose. A breakout rule means "price went above the level the
 * market had already set", and a rolling high that includes the current bar is
 * satisfied by its own high — so every bar breaks out of itself and the strategy
 * takes a trade on all of them.
 */
export function rollingHigh(high: number[], period: number): number[] {
  const out = new Array<number>(high.length).fill(NaN);
  for (let i = period; i < high.length; i += 1) {
    let max = -Infinity;
    for (let j = i - period; j < i; j += 1) max = Math.max(max, high[j]!);
    out[i] = max;
  }
  return out;
}

/** Lowest low over the previous `period` bars, excluding the current one. */
export function rollingLow(low: number[], period: number): number[] {
  const out = new Array<number>(low.length).fill(NaN);
  for (let i = period; i < low.length; i += 1) {
    let min = Infinity;
    for (let j = i - period; j < i; j += 1) min = Math.min(min, low[j]!);
    out[i] = min;
  }
  return out;
}

/**
 * The previous UTC day's high and low, carried forward across that day's bars.
 *
 * "Previous day high" is one of the most common levels in a discretionary rule set,
 * and it cannot be expressed as a rolling window: on H1 the previous day is 24 bars
 * back on a Tuesday and 72 on a Monday. This walks the calendar instead.
 *
 * UTC rather than the broker's server day. Server midnight varies by broker (and by
 * daylight saving), so a UTC day is the one definition that gives every trader the
 * same backtest for the same strategy.
 */
export function previousDayLevels(
  times: number[],
  high: number[],
  low: number[],
): { prevHigh: number[]; prevLow: number[] } {
  const n = times.length;
  const prevHigh = new Array<number>(n).fill(NaN);
  const prevLow = new Array<number>(n).fill(NaN);

  const dayOf = (ms: number) => Math.floor(ms / 86_400_000);

  let currentDay = n ? dayOf(times[0]!) : 0;
  let dayHigh = -Infinity;
  let dayLow = Infinity;
  let lastHigh = NaN;
  let lastLow = NaN;

  for (let i = 0; i < n; i += 1) {
    const day = dayOf(times[i]!);
    if (day !== currentDay) {
      // A gap of more than one calendar day is a weekend or a holiday. The
      // completed day's range still becomes "previous day", because that is the
      // last day the market actually traded — which is what the level means.
      lastHigh = dayHigh === -Infinity ? lastHigh : dayHigh;
      lastLow = dayLow === Infinity ? lastLow : dayLow;
      currentDay = day;
      dayHigh = -Infinity;
      dayLow = Infinity;
    }
    prevHigh[i] = lastHigh;
    prevLow[i] = lastLow;
    dayHigh = Math.max(dayHigh, high[i]!);
    dayLow = Math.min(dayLow, low[i]!);
  }

  return { prevHigh, prevLow };
}
