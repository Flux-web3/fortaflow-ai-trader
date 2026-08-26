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

/** The three series a directional-movement reading is made of. */
export interface AdxSeries {
  /** Trend strength, 0–100, with no direction in it. */
  adx: number[];
  /** Share of the range that moved up — the +DI line. */
  plusDi: number[];
  /** Share of the range that moved down — the -DI line. */
  minusDi: number[];
}

/**
 * Wilder's ADX, with the two directional indicators it is built from.
 *
 * Same smoothing as `atr` above, deliberately: the running form here is
 * `(prev * (period - 1) + x) / period`, not a simple mean of the last `period`
 * values. Wilder's smoothing has a much longer memory than an SMA of the same
 * length, and on a 14-period ADX the two read 4–6 points apart during a trend —
 * which straddles the 20 and 25 levels every ADX rule is written around. The
 * smoothed true range computed inside this function is `atr(high, low, close,
 * period)` bar for bar; that is an invariant worth holding onto rather than a
 * coincidence, because it is what makes "ADX > 25 and stop at 2×ATR" agree with
 * itself about how volatile the last fortnight was.
 *
 * WHY ADX WARMS UP TWICE
 * +DI and -DI are ratios of smoothed movement to smoothed range, so they arrive at
 * bar `period` alongside ATR. ADX is then a *second* Wilder smoothing, of DX, so its
 * seed is the mean of the first `period` DX values and its first bar is
 * `2 * period - 1`. With the default that is bar 27, not bar 14. Charting packages
 * draw it there too, and a shortcut that starts ADX at bar 14 reports a trend-strength
 * number built from a single bar of DX — high, unstable, and exactly the value that
 * makes an "ADX above 25" filter wave through the first month of every backtest.
 * DI is still written on short histories where ADX cannot be, because a rule may
 * reference DI alone.
 *
 * WHY THE ZERO CASES ARE PINNED TO 0 RATHER THAN LEFT AS NaN
 * A flat series has zero true range, so +DI and -DI are both 0/0, and then DX is
 * 0/0 again. NaN is the honest answer for one bar but it is not survivable here:
 * ADX is a recursion over DX, so a single NaN DX makes every later bar NaN too —
 * the same defect `macd` documents for its signal seed, and it would silently turn
 * off an ADX filter for the whole run after one motionless bar. Zero is also the
 * right answer rather than merely a convenient one: a market that did not move has
 * no directional movement and no trend strength.
 */
export function adx(high: number[], low: number[], close: number[], period = 14): AdxSeries {
  const n = close.length;
  const blank = () => new Array<number>(n).fill(NaN);
  const out: AdxSeries = { adx: blank(), plusDi: blank(), minusDi: blank() };
  if (period < 1 || n <= period) return out;

  // True range and the two directional movements. All three are defined from the
  // second bar onward — each needs the bar before it — so index 0 stays at zero and
  // is never summed, matching how `atr` starts its window at 1.
  const trueRange = new Array<number>(n).fill(0);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const prevClose = close[i - 1]!;
    trueRange[i] = Math.max(
      high[i]! - low[i]!,
      Math.abs(high[i]! - prevClose),
      Math.abs(low[i]! - prevClose),
    );
    const up = high[i]! - high[i - 1]!;
    const down = low[i - 1]! - low[i]!;
    // Only the larger of the two extensions counts, and only when it is positive.
    // An inside bar extends in neither direction and an outside bar extends in both;
    // Wilder's rule credits the dominant side and zeroes the other, so the two DM
    // series are never both non-zero on the same bar. Scoring both would make DX
    // small on precisely the wide, decisive bars that define a trend.
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }

  let trSum = 0;
  let plusSum = 0;
  let minusSum = 0;
  for (let i = 1; i <= period; i += 1) {
    trSum += trueRange[i]!;
    plusSum += plusDm[i]!;
    minusSum += minusDm[i]!;
  }
  let smoothTr = trSum / period;
  let smoothPlus = plusSum / period;
  let smoothMinus = minusSum / period;

  const dx = blank();
  const writeBar = (i: number) => {
    const plus = smoothTr === 0 ? 0 : (100 * smoothPlus) / smoothTr;
    const minus = smoothTr === 0 ? 0 : (100 * smoothMinus) / smoothTr;
    out.plusDi[i] = plus;
    out.minusDi[i] = minus;
    const spread = plus + minus;
    dx[i] = spread === 0 ? 0 : (100 * Math.abs(plus - minus)) / spread;
  };
  writeBar(period);

  for (let i = period + 1; i < n; i += 1) {
    smoothTr = (smoothTr * (period - 1) + trueRange[i]!) / period;
    smoothPlus = (smoothPlus * (period - 1) + plusDm[i]!) / period;
    smoothMinus = (smoothMinus * (period - 1) + minusDm[i]!) / period;
    writeBar(i);
  }

  // DX exists from `period` onward, so its own `period`-long seed window ends at
  // 2 * period - 1. Anything shorter gets DI without ADX rather than a fabricated one.
  if (n < 2 * period) return out;
  let dxSum = 0;
  for (let i = period; i < 2 * period; i += 1) dxSum += dx[i]!;
  let prev = dxSum / period;
  out.adx[2 * period - 1] = prev;
  for (let i = 2 * period; i < n; i += 1) {
    prev = (prev * (period - 1) + dx[i]!) / period;
    out.adx[i] = prev;
  }
  return out;
}

/** The two lines a stochastic oscillator is read as. */
export interface StochasticSeries {
  /** The smoothed %K line — where the close sits in the recent range. */
  k: number[];
  /** %D: a moving average of %K, the slower line crossovers are measured against. */
  d: number[];
}

/**
 * The stochastic oscillator: where the close sits inside the recent high-low range.
 *
 * INCLUSIVE WINDOW, UNLIKE rollingHigh AND rollingLow
 * The range is taken over the last `kPeriod` bars *including the current one*. The
 * `rollingHigh`/`rollingLow` pair below is deliberately exclusive, because a breakout
 * rule must not be satisfied by the bar's own high — but reusing them here would be a
 * bug, not a saving. A stochastic asks "is today's close at the top of the range it
 * belongs to", and excluding today's own bar lets %K read above 100 or below 0 on
 * every bar that makes a new extreme, which is not a value the 80/20 levels mean
 * anything against. So the window is computed locally and the extremes come from
 * `high` and `low`, not from `close`: an intrabar spike is part of the range a trader
 * sees on the chart.
 *
 * DEFAULTS ARE THE SLOW STOCHASTIC (14, 3, 3)
 * `kSmoothing = 3` rather than 1. MT4 and MT5 ship the Stochastic Oscillator with a
 * slowing factor of 3, and this app's users arrive from those platforms with rules
 * already written against that line. The unsmoothed "fast" %K is a noticeably jumpier
 * series that touches 80 and 20 far more often, so defaulting to it would report more
 * signals than the trader's own chart ever showed. Pass `kSmoothing = 1` for the fast
 * form.
 *
 * WARM-UP IS CUMULATIVE, AND THE SMOOTHING IS SLICED
 * Raw %K starts at `kPeriod - 1`, %K at `kPeriod - 1 + (kSmoothing - 1)`, and %D one
 * `dPeriod` after that. Each average is taken over the valid stretch alone and written
 * back at its true offset, for the reason `macd` spells out: `sma` carries a running
 * sum, a NaN entering that sum never leaves it, and averaging a NaN-prefixed series
 * returns NaN for every bar to the end of the history.
 *
 * A ZERO-WIDTH RANGE READS 50, NOT NaN
 * When the window's high equals its low the position of the close inside it is 0/0.
 * 50 is the limit and the useful answer: the close is at neither extreme, so neither
 * "%K above 80" nor "%K below 20" fires. NaN would be defensible for one bar but it
 * would then enter the %K and %D running sums and poison them permanently — a
 * motionless hour on an illiquid pair would disable the oscillator for the rest of the
 * run. 0 or 100 are the other common choices and both are worse: each one silently
 * satisfies one half of every overbought/oversold rule on flat data.
 */
export function stochastic(
  high: number[],
  low: number[],
  close: number[],
  kPeriod = 14,
  kSmoothing = 3,
  dPeriod = 3,
): StochasticSeries {
  const n = close.length;
  const blank = () => new Array<number>(n).fill(NaN);
  const out: StochasticSeries = { k: blank(), d: blank() };
  if (kPeriod < 1 || kSmoothing < 1 || dPeriod < 1 || n < kPeriod) return out;

  const raw = blank();
  for (let i = kPeriod - 1; i < n; i += 1) {
    let highest = -Infinity;
    let lowest = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j += 1) {
      highest = Math.max(highest, high[j]!);
      lowest = Math.min(lowest, low[j]!);
    }
    const span = highest - lowest;
    raw[i] = span === 0 ? 50 : (100 * (close[i]! - lowest)) / span;
  }

  const rawFirst = kPeriod - 1;
  const smoothed = sma(raw.slice(rawFirst), kSmoothing);
  for (let i = 0; i < smoothed.length; i += 1) {
    const value = smoothed[i]!;
    if (Number.isNaN(value)) continue;
    out.k[rawFirst + i] = value;
  }

  const kFirst = rawFirst + kSmoothing - 1;
  if (kFirst >= n) return out;
  const signal = sma(out.k.slice(kFirst), dPeriod);
  for (let i = 0; i < signal.length; i += 1) {
    const value = signal[i]!;
    if (Number.isNaN(value)) continue;
    out.d[kFirst + i] = value;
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

/** The three lines of a Bollinger Band, plus the two readings derived from them. */
export interface BollingerBands {
  /** The `period` SMA the bands are drawn around. */
  middle: number[];
  /** Middle plus `multiplier` standard deviations. */
  upper: number[];
  /** Middle minus `multiplier` standard deviations. */
  lower: number[];
  /** Band width as a percentage of the middle band — the squeeze reading. */
  bandwidth: number[];
  /** Where the input value sits across the band: 0 at the lower, 1 at the upper. */
  percentB: number[];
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
 *
 * BANDWIDTH AND %B LIVE HERE RATHER THAN IN FUNCTIONS OF THEIR OWN
 * Both are pure functions of the three bands, and both need the same window this loop
 * already has. Exposing them as separate functions would mean recomputing the rolling
 * variance a second and a third time, and — worse — would let a caller pair a %B from
 * one (period, multiplier) with bands from another, so the number displayed and the
 * number tested could disagree. Returning all five together makes that unrepresentable.
 *
 * THE TWO SCALES ARE DIFFERENT ON PURPOSE
 * `bandwidth` is `(upper - lower) / middle` times 100, so it reads in percent of the
 * basis. `percentB` is `(value - lower) / (upper - lower)` with no multiplier, so it
 * reads 0 at the lower band, 0.5 at the basis and 1 at the upper. That looks
 * inconsistent and is the deliberate choice: %B's whole content is its landmarks, and
 * traders state them as "%B above 1" for a close outside the upper band and "%B below
 * 0" for one outside the lower — numbers that only exist on the 0-1 scale. Bandwidth
 * has no landmark, and every squeeze threshold in circulation is quoted in percent
 * ("bandwidth below 4"). Both scales are in circulation — StockCharts' BandWidth is the
 * ratio times 100, and several packages plot the bare ratio instead. The bare ratio was
 * rejected because on FX it sits near 0.01–0.05, so "bandwidth below 4" — the way the
 * rule is actually typed — would be true on every bar, and a squeeze filter that never
 * filters anything is the failure that is hardest to notice.
 *
 * A ZERO-WIDTH BAND READS %B = 0.5
 * On a flat window the bands collapse onto the basis and %B is 0/0. 0.5 is the exact
 * limit rather than a fudge: price *is* the mean, and it is at neither edge. NaN would
 * make "%B below 0" and "%B above 1" both silently false too, but it would also spread
 * into anything that later averages the series, so the finite answer is preferred.
 */
export function bollinger(values: number[], period = 20, multiplier = 2): BollingerBands {
  const n = values.length;
  const blank = () => new Array<number>(n).fill(NaN);
  const out: BollingerBands = {
    middle: blank(),
    upper: blank(),
    lower: blank(),
    bandwidth: blank(),
    percentB: blank(),
  };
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
    // `2 * spread` rather than `upper - lower` so the width does not go through a
    // subtraction of two numbers that are large relative to their difference.
    out.bandwidth[i] = mean === 0 ? NaN : (100 * (2 * spread)) / mean;
    // Written as `(value - mean) + spread` rather than the textbook `value - lower`.
    // The two are algebraically identical and the rearranged one is strictly more
    // accurate: `value - lower` rounds twice, once forming `mean - spread` and again
    // subtracting it from a number of the same magnitude, and the result it loses
    // precision in is the small deviation that %B is entirely made of. Here the
    // deviation is formed directly, and for price data it is formed exactly — `value`
    // and its own rolling mean are always within a factor of two of each other, which
    // is the condition under which a floating-point subtraction is error-free.
    // The payoff is a guarantee rather than a smaller error bar: a close sitting
    // exactly on the basis gives `spread / (2 * spread)`, and since scaling by two is
    // exact in binary that is exactly 0.5. The textbook form returns 0.5000000000000001
    // there, which is not a rounding curiosity — %B's midpoint is a documented landmark
    // and a strategy comparing %B against 0.5 would see the wrong side of it.
    out.percentB[i] = spread === 0 ? 0.5 : (value - mean + spread) / (2 * spread);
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

/**
 * Session-anchored VWAP: the volume-weighted average price since the day began.
 *
 * A cumulative average, not a rolling one. VWAP's meaning is "the average price
 * everyone who traded today paid", so it has to start over each session — a 20-bar
 * rolling volume-weighted mean is a different indicator that happens to share the
 * name, and it never has the property VWAP is used for, which is that early bars keep
 * their weight all day.
 *
 * THE DAY BOUNDARY IS UTC MIDNIGHT, AND THAT IS NOT THE NEW YORK SESSION OPEN
 * The anchor is `Math.floor(ms / 86_400_000)`, the same bucketing `previousDayLevels`
 * above and `dayOf` in the engine's replay loop use, so all three agree on which bars
 * belong to which day. Traders who anchor VWAP to the New York open (17:00 the previous
 * day for FX futures, or 09:30 New York for equities) will get a different line from
 * this one, and the difference is largest in the hours after their anchor and before
 * ours: at 08:00 UTC a New-York-anchored VWAP has fifteen hours of volume behind it and
 * this one has eight, so the two can sit far apart and the line here can be on the
 * other side of price. That is a real limitation, not a rounding difference. UTC is
 * chosen anyway for the reason `previousDayLevels` gives: a broker's server midnight
 * moves with the broker and with daylight saving, and a UTC day is the one definition
 * under which the same strategy backtests the same way for every user.
 *
 * Typical price `(high + low + close) / 3` is the weighted input, not the close.
 * That is the standard definition and it matters on the anchoring bar of each session,
 * where the close alone can be at one edge of a wide bar.
 *
 * NO VOLUME MEANS NaN, NOT AN UNWEIGHTED AVERAGE
 * Spot FX feeds routinely report zero volume, or tick counts, or nothing at all. When
 * the session's cumulative volume is zero the quotient is 0/0, and the tempting
 * fallback — the plain mean of typical prices — is refused. That series is a different
 * indicator wearing VWAP's label, and a trader comparing price against it would be
 * reading a rule the engine invented. NaN compares false against everything, so a VWAP
 * rule on a volumeless feed simply never matches, which is visible in the results
 * rather than silently wrong in them.
 */
export function vwap(
  times: number[],
  high: number[],
  low: number[],
  close: number[],
  volume: number[],
): number[] {
  const n = times.length;
  const out = new Array<number>(n).fill(NaN);

  const dayOf = (ms: number) => Math.floor(ms / 86_400_000);

  let currentDay = n ? dayOf(times[0]!) : 0;
  let cumulativeNotional = 0;
  let cumulativeVolume = 0;

  for (let i = 0; i < n; i += 1) {
    const day = dayOf(times[i]!);
    if (day !== currentDay) {
      // Any change of day resets, including a weekend gap. There is no carrying over:
      // Monday's VWAP anchored to Friday's volume would answer a question nobody asks.
      currentDay = day;
      cumulativeNotional = 0;
      cumulativeVolume = 0;
    }
    const typical = (high[i]! + low[i]! + close[i]!) / 3;
    // `?? 0` rather than `!` because a feed can hand over a short or absent volume
    // column, and the honest result of that is the no-volume NaN below, not a crash.
    const traded = volume[i] ?? 0;
    cumulativeNotional += typical * traded;
    cumulativeVolume += traded;
    out[i] = cumulativeVolume === 0 ? NaN : cumulativeNotional / cumulativeVolume;
  }

  return out;
}
