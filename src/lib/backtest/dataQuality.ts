/**
 * Whether the price series is fit to be tested against, decided before anything is.
 *
 * WHY THIS FILE EXISTS
 * The engine used to accept any array of 50 or more candles. Three checks stood between a
 * trader and a result: enough bars, positive capital, positive risk. Nothing looked at the
 * bars themselves. That is the one class of defect a backtest cannot survive, because bad
 * price data does not announce itself as bad — it announces itself as a *strategy finding*.
 * A duplicated bar doubles a signal. A bar whose high sits below its close manufactures a
 * stop-out at a price that never traded. An out-of-order bar makes a crossover fire
 * backwards. Every one of those produces a confident number on a screen with no marking on
 * it, and the trader's only clue is usually "0 trades", which reads as "the strategy does
 * not work".
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 * It does not repair anything. Not sorting the series, not de-duplicating it, not dropping
 * the malformed bar, not clamping a high up to the close. Repairing is the tempting option
 * and it is the one thing that must not happen here: a silently repaired series produces a
 * backtest that cannot be reconciled with the data the trader can go and look at, and the
 * repair is invisible in the result. So a fault is either fatal — the run is refused, with
 * the offending bar named — or it is advisory and gets a note the result page shows beside
 * the metrics. Nothing in between, and nothing quiet.
 *
 * FATAL VERSUS ADVISORY
 * The line is whether the fault is local or global. Bars in the wrong order, two bars
 * claiming the same instant, a NaN price, a price of zero, a high below the low: each of
 * those makes the arithmetic downstream of it meaningless rather than merely uncertain, and
 * there is no honest way to report a number computed through one. Gaps, flat bars and a
 * feed with no volume are all *normal* in real market data — a weekend is a gap, a quiet
 * hour is a flat bar, and no retail forex feed carries true volume — so those are reported
 * and the run continues.
 *
 * WHERE THE FINDINGS GO
 * Advisory findings are prepended to `diagnostics.notes`, ahead of the strategy notes,
 * because a data caveat changes how everything below it should be read. They go in `notes`
 * rather than a structured `diagnostics.dataQuality` key for a boring reason worth writing
 * down: `notes` already exists, is already rendered, and already round-trips through the
 * jsonb column. A structured key is the better shape and is what this should become — the
 * findings are returned structured for exactly that reason — but it needs a field added to
 * `BacktestDiagnostics`, and that can be done in one commit later without touching this.
 */

import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME, VOLUME, type Candle } from "../marketData/types";
import type { DataQualityRecord } from "../types/quant";

const DAY_MS = 86_400_000;

/**
 * 1970-01-01 was a Thursday, and `getUTCDay()` calls Thursday 4.
 *
 * So the weekday of a whole-day index is `(index + THURSDAY) % 7`, which is how the
 * weekend test below avoids constructing a `Date` per day of every gap it measures.
 */
const THURSDAY = 4;
const SATURDAY = 6;

export type DataQualityKind =
  | "unsorted"
  | "duplicate-timestamp"
  | "non-finite-value"
  | "non-positive-price"
  | "invalid-ohlc"
  | "gap"
  | "stale-bars"
  | "no-volume";

export interface DataQualityFinding {
  kind: DataQualityKind;
  /** Ready to render as-is. Names the bar, because "bad data" is not actionable. */
  message: string;
  /** Bars involved. 1 for the single-bar faults, so a caller can always sum it. */
  count: number;
  /** The first bar that triggered it, so the trader can go and look at that bar. */
  firstIndex: number;
  /** That bar's open time in UTC, which is the form every other field here uses. */
  firstTime: string;
}

export interface DataQualityReport {
  /**
   * Faults that make the run meaningless. A non-empty list means refuse, not warn.
   *
   * Ordered by how early in the series the fault appears, so the message a trader reads
   * first points at the bar they should look at first.
   */
  fatal: DataQualityFinding[];
  /** Faults worth showing beside the result, in the order they are worth reading. */
  advisory: DataQualityFinding[];
  /**
   * The counts behind the findings (FFB-008), so the distinction between a market closure
   * and missing data survives into the stored record rather than only into a sentence.
   */
  stats: {
    intervalMs: number;
    expectedClosureGaps: number;
    unexplainedGaps: number;
    flatBars: number;
    volumeReported: boolean;
  };
}

/** UTC, to the minute — enough to find a bar in a chart, short enough to read. */
function stamp(ms: number): string {
  if (!Number.isFinite(ms)) return "an unreadable timestamp";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** Thousands separators, because bar 4812 and bar 48120 are hard to tell apart. */
const barNo = (index: number) => (index + 1).toLocaleString("en-US");

/**
 * Whether a span of time contains a UTC Saturday.
 *
 * The test that separates "the market was closed" from "the feed lost bars". Written
 * against whole-day indices rather than `Date` objects so a 40-day gap in a daily series
 * costs 40 integer comparisons rather than 40 allocations, and capped because a gap long
 * enough to overflow the loop necessarily contains a weekend anyway.
 */
function spansWeekend(fromMs: number, toMs: number): boolean {
  const first = Math.floor(fromMs / DAY_MS);
  const last = Math.floor(toMs / DAY_MS);
  if (last - first > 7) return true;
  for (let day = first; day <= last; day += 1) {
    if ((day + THURSDAY) % 7 === SATURDAY) return true;
  }
  return false;
}

/**
 * The interval the series is actually on, taken as the most common gap rather than the
 * first one or the mean.
 *
 * The first gap is wrong whenever the series happens to start on a Friday. The mean is
 * wrong for every instrument that closes at a weekend, which is every instrument except
 * crypto — with hourly forex bars the mean gap is about 1.4 hours and a real 3-hour hole
 * would not register against it. The mode is the only one of the three that says "this is
 * an hourly series" about an hourly series.
 */
function modalInterval(candles: Candle[]): number {
  const counts = new Map<number, number>();
  for (let i = 1; i < candles.length; i += 1) {
    const previous = candles[i - 1]?.[OPEN_TIME];
    const current = candles[i]?.[OPEN_TIME];
    if (previous === undefined || current === undefined) continue;
    const delta = current - previous;
    if (!Number.isFinite(delta) || delta <= 0) continue;
    counts.set(delta, (counts.get(delta) ?? 0) + 1);
  }

  let mode = 0;
  let best = 0;
  for (const [delta, count] of counts) {
    // Ties break toward the shorter interval: a series with equal numbers of 1h and 2h
    // gaps is an hourly series with holes, not a two-hourly series with extra bars.
    if (count > best || (count === best && delta < mode)) {
      mode = delta;
      best = count;
    }
  }
  return mode;
}

/**
 * A gap has to be more than this many intervals to count as one.
 *
 * 1.5 rather than 2, because a single missing bar in an hourly series is a 2x gap and is
 * exactly the case worth catching — one missing hour is where a rule reading "the previous
 * bar" quietly reads the bar before that instead. Below 1.5 the check would fire on the
 * rounding in a provider's own timestamps.
 */
const GAP_MULTIPLE = 1.5;

/**
 * Flat bars have to reach this share of the series before they are worth a note.
 *
 * A handful of bars where nothing traded is ordinary, and on a one-minute series in a quiet
 * hour it is expected. A twentieth of the series is something else: a provider carrying the
 * last price forward through a hole it has no data for. Those bars read as zero volatility,
 * which lowers ATR — and because position size is risk divided by an ATR-derived stop
 * distance, a lowered ATR raises every position the strategy took. That is a metric-changing
 * fault dressed as quiet data, which is why it gets a note rather than nothing.
 *
 * The floor exists so a short series cannot hide behind the percentage: 5% of 60 bars is 3,
 * and three fabricated bars in a 60-bar run is worth saying out loud.
 */
const STALE_SHARE = 0.05;
const STALE_FLOOR = 3;

/**
 * Everything wrong with a candle series that can be known without a strategy.
 *
 * One pass for the per-bar faults, a second for the interval faults, and each kind
 * aggregated into a single finding carrying its count and its first offender — a series
 * with 400 malformed bars should produce one sentence naming the first, not 400 sentences.
 */
export function inspectCandles(candles: Candle[]): DataQualityReport {
  const fatal: DataQualityFinding[] = [];
  const advisory: DataQualityFinding[] = [];

  const nonFinite: number[] = [];
  const nonPositive: number[] = [];
  const invalidOhlc: number[] = [];
  const unsorted: number[] = [];
  const duplicate: number[] = [];
  let stale = 0;
  let staleFirst = -1;
  let volumeSeen = false;

  let previousTime = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i];
    if (!candle) continue;

    const time = candle[OPEN_TIME];
    const open = candle[OPEN];
    const high = candle[HIGH];
    const low = candle[LOW];
    const close = candle[CLOSE];
    const volume = candle[VOLUME];

    if (![time, open, high, low, close].every(Number.isFinite)) {
      nonFinite.push(i);
      // Every check below reads these numbers. Comparing NaN produces false rather than
      // an error, so continuing here is what stops one bad bar reporting itself four times.
      previousTime = Number.isFinite(time) ? time : previousTime;
      continue;
    }

    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) nonPositive.push(i);
    else if (high < low || high < open || high < close || low > open || low > close) {
      invalidOhlc.push(i);
    }

    if (time === previousTime) duplicate.push(i);
    else if (time < previousTime) unsorted.push(i);
    previousTime = time;

    if (open === high && high === low && low === close) {
      stale += 1;
      if (staleFirst < 0) staleFirst = i;
    }

    if (Number.isFinite(volume) && volume > 0) volumeSeen = true;
  }

  const at = (index: number): { firstIndex: number; firstTime: string } => ({
    firstIndex: index,
    firstTime: stamp(candles[index]?.[OPEN_TIME] ?? Number.NaN),
  });

  if (nonFinite.length) {
    const first = nonFinite[0] ?? 0;
    fatal.push({
      kind: "non-finite-value",
      count: nonFinite.length,
      ...at(first),
      message:
        `${nonFinite.length === 1 ? "One price bar" : `${nonFinite.length.toLocaleString("en-US")} price bars`} ` +
        `carry a value that is not a number — the first is bar ${barNo(first)}. Every indicator ` +
        `reading one of those spreads it forward through the rest of the series, so this run was ` +
        `not attempted. Reload the price data for this instrument and period.`,
    });
  }

  if (nonPositive.length) {
    const first = nonPositive[0] ?? 0;
    fatal.push({
      kind: "non-positive-price",
      count: nonPositive.length,
      ...at(first),
      message:
        `Bar ${barNo(first)} (${stamp(candles[first]?.[OPEN_TIME] ?? Number.NaN)}) prices this ` +
        `instrument at zero or below, and ${nonPositive.length === 1 ? "it is not alone in the series" : `${nonPositive.length.toLocaleString("en-US")} bars do`}. ` +
        `Position size is risk divided by a stop distance measured in price, so a price of zero ` +
        `does not produce a bad trade — it produces an unbounded one. This run was not attempted.`,
    });
  }

  if (invalidOhlc.length) {
    const first = invalidOhlc[0] ?? 0;
    const bar = candles[first];
    fatal.push({
      kind: "invalid-ohlc",
      count: invalidOhlc.length,
      ...at(first),
      message:
        `Bar ${barNo(first)} (${stamp(bar?.[OPEN_TIME] ?? Number.NaN)}) is impossible: open ` +
        `${bar?.[OPEN]}, high ${bar?.[HIGH]}, low ${bar?.[LOW]}, close ${bar?.[CLOSE]} — the high ` +
        `and low do not contain the prices the bar traded at. ` +
        `${invalidOhlc.length === 1 ? "It is the only such bar" : `${invalidOhlc.length.toLocaleString("en-US")} bars are like this`}. ` +
        `Stops and targets are tested against the high and the low, so a bar like this invents a ` +
        `fill at a price that never traded. The bar was left exactly as the provider sent it and ` +
        `the run was refused, because correcting it would put a number on your screen that you ` +
        `cannot check against the chart.`,
    });
  }

  if (unsorted.length) {
    const first = unsorted[0] ?? 0;
    fatal.push({
      kind: "unsorted",
      count: unsorted.length,
      ...at(first),
      message:
        `The price bars are not in chronological order — bar ${barNo(first)} ` +
        `(${stamp(candles[first]?.[OPEN_TIME] ?? Number.NaN)}) is dated before the bar in front ` +
        `of it. The engine walks the series forward exactly once, so out-of-order bars make a ` +
        `crossover fire backwards and a stop trigger before the trade opens. Sorting them here ` +
        `would be a guess about what the feed meant, so the run was refused instead.`,
    });
  }

  if (duplicate.length) {
    const first = duplicate[0] ?? 0;
    fatal.push({
      kind: "duplicate-timestamp",
      count: duplicate.length,
      ...at(first),
      message:
        `${duplicate.length === 1 ? "A price bar repeats" : `${duplicate.length.toLocaleString("en-US")} price bars repeat`} ` +
        `a timestamp already in the series — the first is bar ${barNo(first)} at ` +
        `${stamp(candles[first]?.[OPEN_TIME] ?? Number.NaN)}. A repeated bar counts twice toward ` +
        `every average and can fire the same signal twice, and there is no way to tell from here ` +
        `which copy is the real one. Reload the price data rather than letting the run pick one.`,
    });
  }

  // Fatal findings read best in series order — the trader looks at the earliest bad bar.
  fatal.sort((a, b) => a.firstIndex - b.firstIndex);

  const interval = modalInterval(candles);
  let expectedClosureGaps = 0;
  let unexplainedGaps = 0;
  if (interval > 0 && !fatal.length) {
    /*
     * Gaps are only measured on a series that is otherwise sound. On an unsorted or
     * duplicated series every "gap" is an artefact of the fault already reported, and
     * adding a second finding about it would send the trader looking in the wrong place.
     */
    const threshold = interval * GAP_MULTIPLE;
    let gaps = 0;
    let weekendGaps = 0;
    let firstGap = -1;
    let largestGap = 0;
    let largestGapIndex = -1;

    for (let i = 1; i < candles.length; i += 1) {
      const previous = candles[i - 1]?.[OPEN_TIME];
      const current = candles[i]?.[OPEN_TIME];
      if (previous === undefined || current === undefined) continue;
      const delta = current - previous;
      if (delta <= threshold) continue;

      gaps += 1;
      if (spansWeekend(previous, current)) {
        weekendGaps += 1;
        continue;
      }
      if (firstGap < 0) firstGap = i;
      if (delta > largestGap) {
        largestGap = delta;
        largestGapIndex = i;
      }
    }

    const unexplained = gaps - weekendGaps;
    expectedClosureGaps = weekendGaps;
    unexplainedGaps = unexplained;
    if (unexplained > 0 && firstGap >= 0) {
      const hours = largestGap / 3_600_000;
      const size = hours >= 24 ? `${(hours / 24).toFixed(1)} days` : `${hours.toFixed(1)} hours`;
      advisory.push({
        kind: "gap",
        count: unexplained,
        ...at(firstGap),
        message:
          `${unexplained === 1 ? "One gap" : `${unexplained.toLocaleString("en-US")} gaps`} in the ` +
          `price data cannot be explained by a weekend — the largest is ${size} before bar ` +
          `${barNo(largestGapIndex)} (${stamp(candles[largestGapIndex]?.[OPEN_TIME] ?? Number.NaN)}). ` +
          `Missing bars are not filled in, so a rule that reads the previous bar reads across the ` +
          `hole, and any trade held through one shows the move without the path it took.` +
          (weekendGaps > 0
            ? ` A further ${weekendGaps.toLocaleString("en-US")} gaps are weekends and are expected.`
            : ""),
      });
    }
  }

  const staleThreshold = Math.max(STALE_FLOOR, Math.ceil(candles.length * STALE_SHARE));
  if (stale >= staleThreshold && staleFirst >= 0) {
    const share = ((stale / candles.length) * 100).toFixed(1);
    advisory.push({
      kind: "stale-bars",
      count: stale,
      ...at(staleFirst),
      message:
        `${stale.toLocaleString("en-US")} bars (${share}% of the series) have an identical open, ` +
        `high, low and close — the first is bar ${barNo(staleFirst)} ` +
        `(${stamp(candles[staleFirst]?.[OPEN_TIME] ?? Number.NaN)}). Bars like that are usually a ` +
        `provider carrying the last price through a period it has no data for. They read as zero ` +
        `volatility, which lowers ATR, and because position size is risk divided by an ` +
        `ATR-derived stop distance, a lowered ATR raises every position this run took.`,
    });
  }

  if (!volumeSeen && candles.length > 0) {
    advisory.push({
      kind: "no-volume",
      count: candles.length,
      ...at(0),
      message:
        `This price feed reports no volume on any bar. That is normal for spot forex and gold, ` +
        `where there is no central exchange to report it, but it means a rule about volume has ` +
        `nothing to measure and was not tested.`,
    });
  }

  return {
    fatal,
    advisory,
    stats: {
      intervalMs: interval,
      expectedClosureGaps,
      unexplainedGaps,
      flatBars: stale,
      volumeReported: volumeSeen,
    },
  };
}

export const DATA_QUALITY_VERSION = "dq-1";

/** The stored data-quality record of a run's input (FFB-008). */
export function dataQualityRecord(report: DataQualityReport): DataQualityRecord {
  return {
    version: DATA_QUALITY_VERSION,
    status: report.advisory.length ? "advisory" : "clean",
    ...report.stats,
    findings: report.advisory.map((f) => ({
      kind: f.kind,
      count: f.count,
      firstTime: f.firstTime,
      message: f.message,
    })),
  };
}

/**
 * The fatal findings as one message for `BacktestError`.
 *
 * All of them rather than the first, because they usually share a cause — a feed that lost
 * its ordering is often the same feed that duplicated a bar — and a trader who fixes one
 * and re-runs into the next has been told half of what was known the first time.
 */
export function describeFatalFindings(findings: DataQualityFinding[]): string {
  // The engine only calls this with a non-empty list. The guard is here so a later caller
  // that forgets to check cannot produce the sentence "has 0 faults ... so nothing was run".
  if (!findings.length) return "The price data for this period could not be used.";
  if (findings.length === 1) return findings[0]?.message ?? "The price data could not be used.";
  return (
    `The price data for this period has ${findings.length} faults that make a backtest of it ` +
    `meaningless, so nothing was run.\n\n` +
    findings.map((finding, i) => `${i + 1}. ${finding.message}`).join("\n\n")
  );
}
