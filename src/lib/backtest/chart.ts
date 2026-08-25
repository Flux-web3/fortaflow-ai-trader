/**
 * Turning a finished backtest into the arrays a price chart draws.
 *
 * Pure data. No DOM, no React, no charting library import — the shapes below are
 * structural, so a component can spread them into lightweight-charts (or anything else)
 * and cast the one branded field it needs at that boundary. Keeping the library out of
 * this file is what lets the whole thing be tested with `bun test` and lets the chart
 * library be swapped without touching any of the arithmetic.
 *
 * THE TWO SOURCES OF BARS, AND WHY THAT IS THE WHOLE PROBLEM
 * A run just executed in this tab returns its `bars` in memory and every trade carries
 * `entryIndex`/`exitIndex` into that exact array — placement is O(1) and exact. A run
 * re-read from the database has no bars (they are ~1MB per run and are deliberately not
 * persisted), so the page re-fetches candles from the provider and the trades have only
 * ISO timestamps. A re-fetch is not a guarantee of the same bars: the provider may have
 * revised candles, may not reach as far back as the original run did, or may serve a
 * slightly different window.
 *
 * Everything unusual about this module follows from that. A trade whose bar cannot be
 * found is REPORTED, never nudged to the nearest edge and never quietly dropped, because
 * a marker silently moved to the first available bar is a chart that lies about when the
 * trade happened. Same rule for absent levels: `stopPrice`, `targetPrice`, `units` and
 * `exitTime` only became columns in migration 0011 and are nullable, so a run stored
 * before it genuinely has no stop on record. `toBacktestTrade` omits those keys rather
 * than zeroing them, and this file preserves that distinction to the end — an absent stop
 * draws NO line, because a line at 0 is a claim that the trade risked everything down to
 * zero, which is a lie about what the trader did.
 *
 * NO COLOURS ANYWHERE IN THIS FILE
 * Colours live in CSS custom-property design tokens and are resolved by the component, so
 * they follow the theme and stay in one place. What this file emits instead is the
 * semantics a colour is chosen from — direction, side of the bar, win or loss, the R
 * multiple — which is also what makes these outputs assertable in a test.
 */

import type { BacktestBar, BacktestTrade, Direction } from "../types";
import type { Candle, CandlesResponse } from "../marketData/types";
import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME } from "../marketData/types";
// Aliased because `formatR` below names its parameter `rMultiple`, which would shadow it.
import { rMultiple as rMultipleLabel } from "../format";

/**
 * A chart timestamp: epoch SECONDS.
 *
 * An alias rather than a branded type on purpose. lightweight-charts' `UTCTimestamp` is
 * nominal, so nothing this file could produce would be assignable to it without a cast at
 * the component boundary; branding here would only add a second cast on the way in.
 * The name and this docblock carry the unit instead.
 */
export type ChartTime = number;

const MS_PER_SECOND = 1000;

/**
 * `BacktestBar.time` and `Candle[OPEN_TIME]` are epoch MILLISECONDS. Chart timestamps are
 * epoch SECONDS. This is the only place in the module that knows that.
 *
 * Getting it wrong does not throw, which is why it is isolated here: pass seconds where
 * milliseconds are expected and every bar lands in January 1970; pass milliseconds where
 * seconds are expected and they land around the year 51,000. Either way the chart renders
 * an empty grid with a correct-looking axis and no error in the console. If the unit
 * assumption ever changes, exactly one function changes — hence no bare `/ 1000` anywhere
 * else in this file.
 *
 * Floor rather than round: a fractional value is not a valid chart timestamp at all, and
 * of the two integers either side, flooring keeps the instant inside the bar it actually
 * occurred in. Rounding a time 500ms before a bar boundary would move it onto the next
 * bar.
 */
export function toChartTime(epochMs: number): ChartTime {
  return Math.floor(epochMs / MS_PER_SECOND);
}

/**
 * An ISO instant to a chart timestamp, or `null` when the string is not a date.
 *
 * Null instead of NaN or a throw. NaN propagates silently into the binary search below and
 * makes every comparison false, which would resolve the trade to a plausible-looking bar;
 * a throw would lose an otherwise chartable run over one bad row. The caller turns the
 * null into a disclosed, unplaceable trade.
 */
export function isoToChartTime(iso: string): ChartTime | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return toChartTime(ms);
}

/** One point of the price series, in the unit `toChartTime` produces. */
export interface ChartCandle {
  /** Bar open time, epoch SECONDS. */
  time: ChartTime;
  open: number;
  high: number;
  low: number;
  close: number;
}

/**
 * The in-memory path: bars straight off a run that executed in this tab.
 *
 * Index-aligned with the input, which `placeTradesByIndex` depends on — a trade's
 * `entryIndex` indexes the engine's `bars`, and it has to keep indexing the same position
 * after this conversion. So no filtering and no sorting here, ever.
 */
export function barsToSeries(bars: readonly BacktestBar[]): ChartCandle[] {
  return bars.map((bar) => ({
    time: toChartTime(bar.time),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
  }));
}

/**
 * The re-fetch path: provider candles for a run read back from the database.
 *
 * Produces the identical shape to `barsToSeries` so the component has one code path and
 * one set of props regardless of where the run came from. The tuple is unpacked through
 * the exported index constants rather than literal positions — `candle[2]` reads as
 * nothing, and silently swapping high and low would draw plausible candles with inverted
 * wicks.
 */
export function candlesToSeries(candles: readonly Candle[]): ChartCandle[] {
  return candles.map((candle) => ({
    time: toChartTime(candle[OPEN_TIME]),
    open: candle[OPEN],
    high: candle[HIGH],
    low: candle[LOW],
    close: candle[CLOSE],
  }));
}

/**
 * Index of the bar whose interval contains `time`: the LAST bar with `time <= t`.
 * `-1` when `t` precedes the first bar, or the series is empty.
 *
 * Containment rather than equality because a trade timestamp is not obliged to equal a bar
 * open time. The engine fills at a bar's open so it usually does, but a re-fetched series
 * can be on a shifted grid, and a stop or target exit recorded intrabar is genuinely
 * mid-bar. Requiring equality would make those trades unplaceable for no reason; snapping
 * to the NEAREST bar would round an exit forward onto a bar it had not reached yet. The
 * bar you were inside is the honest answer.
 *
 * ASSUMES `series` IS SORTED ASCENDING BY TIME, which is the provider contract (oldest
 * first) and the engine's own ordering. Stated because it cannot be checked cheaply here
 * and because the failure is quiet: binary search over unsorted input does not error, it
 * returns a confidently wrong index, and the chart draws a marker on an unrelated bar.
 * Verifying the order per call would be O(n) and defeat the point of the search.
 *
 * Binary search, not a scan: 12,000+ bars against several hundred trades is a few million
 * comparisons the linear version, which is visibly slow on a chart the trader is waiting
 * to see.
 *
 * No upper bound is applied — past the end of the series this returns the last index.
 * Deciding whether that is "inside the final bar" or "off the end of the data" needs the
 * bar length, which is `placeTradesByTime`'s job, not the search's.
 */
export function findBarIndexAt(series: readonly ChartCandle[], time: ChartTime): number {
  let low = 0;
  let high = series.length - 1;
  let found = -1;
  while (low <= high) {
    // `(low + high) >>> 1` rather than `/ 2`: integer by construction, and no overflow at
    // any array length JavaScript permits.
    const mid = (low + high) >>> 1;
    // Non-null assertion: `mid` is between `low` and `high`, both of which are held inside
    // the array's bounds by the loop, so this index cannot be out of range.
    if (series[mid]!.time <= time) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * The bar length in seconds, inferred from the series, or `null` from fewer than two bars.
 *
 * The MINIMUM positive gap, not the mean and not the last gap. Real series have holes:
 * a weekend on H1 forex is a 48-hour gap, and a holiday is a longer one. The mean and the
 * final gap are both inflated by those, and an inflated bar length widens the bound in
 * `placeTradesByTime` — it would accept a timestamp days past the end of the data as
 * "inside the last bar" and place a marker there. The smallest gap between consecutive
 * bars is the true period on any regular series, and erring small keeps the bound tight.
 */
export function inferBarSeconds(series: readonly ChartCandle[]): number | null {
  let smallest: number | null = null;
  for (let i = 1; i < series.length; i += 1) {
    // Both indices are inside the loop's bounds, hence the assertions.
    const gap = series[i]!.time - series[i - 1]!.time;
    if (gap > 0 && (smallest === null || gap < smallest)) smallest = gap;
  }
  return smallest;
}

/** A trade resolved onto the drawn series. */
export interface PlacedTrade {
  trade: BacktestTrade;
  /** Index into the series passed to the placement function, and its time. */
  entryIndex: number;
  entryTime: ChartTime;
  /**
   * Absent when the trade has no exit to place — either it never closed, or it is from a
   * run stored before 0011 and so has no `exitTime` on record. Both are correct as one
   * marker rather than two; neither is an error, and neither should invent an exit bar.
   */
  exitIndex?: number;
  exitTime?: ChartTime;
  /**
   * Set when the entry placed but the exit fell outside the series — a run whose exit is
   * newer than the bars the provider returned, typically. The entry is still worth drawing;
   * this string exists so the UI can say why the trade has no exit marker instead of the
   * trader assuming the position is still open.
   */
  exitUnplaceableReason?: string;
}

/** A trade that could not be drawn at all, with the reason to show for it. */
export interface UnplaceableTrade {
  trade: BacktestTrade;
  /** Written for a trader reading a chart, not for a log. */
  reason: string;
}

/**
 * Both halves of the answer, always.
 *
 * A partially chartable run is still worth charting — it just has to say so, which is
 * impossible if the unplaceable trades were dropped or if the whole call threw. Missing
 * historical data gets disclosed, never silently repaired.
 */
export interface TradePlacement {
  placed: PlacedTrade[];
  unplaceable: UnplaceableTrade[];
}

/** `2024-03-01 14:00 UTC` — fixed offset, so SSR and the browser render the same string. */
function formatChartTime(time: ChartTime): string {
  return `${new Date(time * MS_PER_SECOND).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** As above, from the ISO string a trade carries; echoes the input if it is not a date. */
function formatIso(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return formatChartTime(toChartTime(ms));
}

type Resolution = { index: number } | { reason: string };

/**
 * One end of one trade against the series, with the out-of-range cases named.
 *
 * `end` is interpolated into the message so the trader is told which end could not be
 * placed; "this trade is not on the chart" without saying whether the entry or the exit
 * went missing is not actionable.
 */
function resolveBarAt(
  series: readonly ChartCandle[],
  time: ChartTime,
  iso: string,
  end: "entry" | "exit",
  barSeconds: number | null,
): Resolution {
  const first = series[0];
  const last = series[series.length - 1];
  if (first === undefined || last === undefined) {
    return { reason: "The price feed returned no bars for this period, so nothing can be drawn." };
  }

  const index = findBarIndexAt(series, time);
  if (index < 0) {
    return {
      reason:
        `This trade's ${end} at ${formatIso(iso)} is earlier than the first bar the price ` +
        `feed returned (${formatChartTime(first.time)}), so it cannot be placed on this chart.`,
    };
  }

  if (index === series.length - 1) {
    if (barSeconds === null) {
      // One bar, so its length is unknowable and the interval it covers is unknown with
      // it. Accepting anything at or after that bar's open would be a guess presented as
      // a placement, so only an exact match counts.
      if (time !== last.time) {
        return {
          reason:
            `This trade's ${end} at ${formatIso(iso)} does not fall on the single bar the ` +
            `price feed returned (${formatChartTime(last.time)}), and with one bar there is ` +
            `no way to tell how long that bar covers, so it cannot be placed.`,
        };
      }
    } else if (time >= last.time + barSeconds) {
      return {
        reason:
          `This trade's ${end} at ${formatIso(iso)} is later than the last bar the price ` +
          `feed returned (${formatChartTime(last.time)}), so it cannot be placed on this chart.`,
      };
    }
  }

  return { index };
}

/**
 * The in-memory path: place trades using the indices the engine already computed.
 *
 * O(1) per trade and exact — the indices were computed against this very array, so there
 * is nothing to search and nothing to approximate. Only usable with the series built from
 * the same run's `bars`; hand it a re-fetched series and the indices refer to a different
 * array, which is precisely why they are never persisted.
 *
 * A missing `entryIndex` is reported rather than repaired. It means a stored trade reached
 * the wrong code path, and searching by timestamp as a fallback here would hide that bug
 * behind results that look fine.
 */
export function placeTradesByIndex(
  trades: readonly BacktestTrade[],
  series: readonly ChartCandle[],
): TradePlacement {
  const placed: PlacedTrade[] = [];
  const unplaceable: UnplaceableTrade[] = [];

  for (const trade of trades) {
    const entryIndex = trade.entryIndex;
    if (entryIndex === undefined) {
      unplaceable.push({
        trade,
        reason:
          "This trade has no bar position recorded, which happens on runs read back from " +
          "storage. Place it by timestamp against re-fetched bars instead.",
      });
      continue;
    }
    const entryBar = series[entryIndex];
    if (entryBar === undefined) {
      unplaceable.push({
        trade,
        reason:
          `This trade points at bar ${entryIndex} of a series that has ${series.length} bars, ` +
          "so the bars on screen are not the bars it was produced from.",
      });
      continue;
    }

    const exitIndex = trade.exitIndex;
    const exitBar = exitIndex === undefined ? undefined : series[exitIndex];
    const exitOutOfRange = exitIndex !== undefined && exitBar === undefined;

    placed.push({
      trade,
      entryIndex,
      entryTime: entryBar.time,
      // Conditional spread, not `exitIndex: undefined`: `exactOptionalPropertyTypes` makes
      // a present-but-undefined key a different type from an absent one, and the whole
      // point of this module is that absent stays absent.
      ...(exitBar !== undefined && exitIndex !== undefined
        ? { exitIndex, exitTime: exitBar.time }
        : {}),
      ...(exitOutOfRange
        ? {
            exitUnplaceableReason:
              `This trade's exit points at bar ${String(exitIndex)} of a series that has ` +
              `${series.length} bars, so no exit marker could be drawn.`,
          }
        : {}),
    });
  }

  return { placed, unplaceable };
}

/**
 * The saved-run path: place trades that have only ISO timestamps, against re-fetched bars.
 *
 * This is the honest one. Every trade either resolves to the bar whose interval contains
 * its timestamp, or comes back in `unplaceable` with a sentence saying why — because the
 * re-fetch is a different request from the one the run was computed against and is under
 * no obligation to return the same bars.
 *
 * `barSeconds` is worth passing when the caller knows the run's timeframe: it is only used
 * to bound the final bar, and an explicit value is better than the inference on a series
 * so short or so gappy that the smallest gap is not the true period.
 *
 * Assumes `series` is ascending — see `findBarIndexAt`.
 */
export function placeTradesByTime(
  trades: readonly BacktestTrade[],
  series: readonly ChartCandle[],
  options: { barSeconds?: number } = {},
): TradePlacement {
  const barSeconds = options.barSeconds ?? inferBarSeconds(series);
  const placed: PlacedTrade[] = [];
  const unplaceable: UnplaceableTrade[] = [];

  for (const trade of trades) {
    // `entryTime` and `date` are the same instant under two names — `date` is the persisted
    // column, `entryTime` the symmetric partner of `exitTime`. Falling back keeps this
    // working on any row that has one but not the other.
    const entryIso = trade.entryTime ?? trade.date;
    const entryTime = isoToChartTime(entryIso);
    if (entryTime === null) {
      unplaceable.push({
        trade,
        reason: `This trade's entry time (${entryIso}) could not be read as a date.`,
      });
      continue;
    }

    const entry = resolveBarAt(series, entryTime, entryIso, "entry", barSeconds);
    if (!("index" in entry)) {
      unplaceable.push({ trade, reason: entry.reason });
      continue;
    }
    const entryBar = series[entry.index]!;

    // No `exitTime` is the ordinary pre-0011 case, not a failure: the entry is placed and
    // the trade simply has no exit marker. Inventing one from `entryIndex + 1` or from the
    // last bar would be fabricating a fill time that was never recorded.
    const exitIso = trade.exitTime;
    if (exitIso === undefined) {
      placed.push({ trade, entryIndex: entry.index, entryTime: entryBar.time });
      continue;
    }

    const exitTime = isoToChartTime(exitIso);
    if (exitTime === null) {
      placed.push({
        trade,
        entryIndex: entry.index,
        entryTime: entryBar.time,
        exitUnplaceableReason: `This trade's exit time (${exitIso}) could not be read as a date.`,
      });
      continue;
    }

    const exit = resolveBarAt(series, exitTime, exitIso, "exit", barSeconds);
    if (!("index" in exit)) {
      placed.push({
        trade,
        entryIndex: entry.index,
        entryTime: entryBar.time,
        exitUnplaceableReason: exit.reason,
      });
      continue;
    }
    const exitBar = series[exit.index]!;

    placed.push({
      trade,
      entryIndex: entry.index,
      entryTime: entryBar.time,
      exitIndex: exit.index,
      exitTime: exitBar.time,
    });
  }

  return { placed, unplaceable };
}

/** Which end of the trade a marker belongs to. */
export type MarkerKind = "entry" | "exit";
/** The order that produced it, which is not the same thing as the direction. */
export type MarkerSide = "buy" | "sell";
/** Which side of the bar the marker sits on. */
export type MarkerAnchor = "aboveBar" | "belowBar";
/** How the trade finished. `scratch` is exactly breakeven, and is neither win nor loss. */
export type TradeOutcome = "win" | "loss" | "scratch";

/**
 * Everything needed to draw one marker except its colour.
 *
 * `direction`, `side`, `outcome`, `rMultiple` and `pnl` are all here so the component can
 * pick a token from whichever of them the design calls for — win/loss tinting, long/short
 * tinting, opacity by R — without this file ever naming a colour or the component having
 * to re-derive the semantics from the trade.
 */
export interface TradeMarker {
  tradeId: string;
  kind: MarkerKind;
  /** Epoch seconds, matching the `time` of the bar it sits on. */
  time: ChartTime;
  barIndex: number;
  /** The price recorded for this end of the trade, for a tooltip or a label. */
  price: number;
  direction: Direction;
  side: MarkerSide;
  position: MarkerAnchor;
  outcome: TradeOutcome;
  rMultiple: number;
  pnl: number;
  /** Short enough to sit on a bar, e.g. `Long entry`, `Exit +1.80R`. */
  label: string;
}

/**
 * Win, loss or scratch — decided on P&L, not on R.
 *
 * The two disagree, and money is the one the trader banked: commission and spread can turn
 * a +0.05R exit into a net loss. Deciding on R would paint that marker as a win. Exact
 * zero stays `scratch` rather than being folded into either side, matching how
 * `metrics.ts` breaks streaks on a breakeven trade instead of extending one arbitrarily.
 */
export function tradeOutcome(trade: BacktestTrade): TradeOutcome {
  if (trade.pnl > 0) return "win";
  if (trade.pnl < 0) return "loss";
  return "scratch";
}

/**
 * `+1.80R` / `-1.00R`, with an explicit sign so a losing exit reads as one at a glance.
 *
 * Delegates rather than signing by hand. The hand-rolled version this replaces was
 * `sign + Math.abs(v).toFixed(2) + "R"`, which matches for every finite input and prints
 * `+InfinityR` for an unbounded R — a trade whose recorded risk rounded to zero. That is a
 * chart label on a real edge case, so it goes through the shared helper and gets `∞R`.
 */
const formatR = (rMultiple: number): string => rMultipleLabel(rMultiple, { digits: 2 });

/**
 * Markers for placed trades: an entry for every one, an exit for every one that has a
 * placed exit bar.
 *
 * Sorted ascending by time, entry before exit at the same timestamp. Not cosmetic —
 * lightweight-charts requires markers in time order and misbehaves on unordered input, and
 * trades arrive sorted by entry, which interleaves wrongly as soon as one trade's exit
 * falls after the next trade's entry.
 *
 * A long's entry marker sits BELOW its bar and its exit ABOVE, inverted for a short, so
 * the pair reads as the arrows a trader expects rather than colliding on one side.
 */
export function tradeMarkers(placed: readonly PlacedTrade[]): TradeMarker[] {
  const markers: TradeMarker[] = [];

  for (const item of placed) {
    const { trade } = item;
    const isLong = trade.direction === "long";
    // The outcome is known at the entry marker only with hindsight. That is legitimate on
    // a backtest chart, whose whole purpose is reviewing trades that have finished; it
    // would be a look-ahead lie on a live chart, so a live view must not reuse this.
    const outcome = tradeOutcome(trade);
    const shared = {
      tradeId: trade.id,
      direction: trade.direction,
      outcome,
      rMultiple: trade.rMultiple,
      pnl: trade.pnl,
    };

    markers.push({
      ...shared,
      kind: "entry",
      time: item.entryTime,
      barIndex: item.entryIndex,
      price: trade.entry,
      side: isLong ? "buy" : "sell",
      position: isLong ? "belowBar" : "aboveBar",
      label: isLong ? "Long entry" : "Short entry",
    });

    if (item.exitTime !== undefined && item.exitIndex !== undefined) {
      markers.push({
        ...shared,
        kind: "exit",
        time: item.exitTime,
        barIndex: item.exitIndex,
        price: trade.exit,
        side: isLong ? "sell" : "buy",
        position: isLong ? "aboveBar" : "belowBar",
        label: `Exit ${formatR(trade.rMultiple)}`,
      });
    }
  }

  return markers.sort((a, b) => a.time - b.time || (a.kind === "entry" ? -1 : 1));
}

/** Which level a price line marks. */
export type PriceLineKind = "entry" | "stop" | "target";

/** One horizontal level. Colour and dash pattern are the component's, as ever. */
export interface PriceLine {
  kind: PriceLineKind;
  price: number;
  label: string;
}

/**
 * The levels for one selected trade — and ONLY the ones that genuinely exist.
 *
 * `stopPrice` and `targetPrice` became columns in 0011 and are nullable, so a run stored
 * before it has no stop on record at all. An absent stop therefore returns no stop line.
 * Not a line at 0, not a line at the entry, not a dotted "unknown" line: a level at 0
 * would be drawn as a real price the trade was willing to fall to, which is a statement
 * about the trader's risk that nothing in the data supports. Returning an array of only
 * the levels present is what makes that impossible to get wrong downstream — there is no
 * field to read the wrong way and no default to forget to check.
 *
 * Non-finite values are dropped for the same reason: NaN or Infinity cannot be drawn, and
 * a chart library handed one either throws or silently rescales the price axis. A literal
 * 0 is deliberately NOT filtered — absence is expressed by the key being missing, so a 0
 * arriving here means something upstream produced one, and drawing it surfaces that rather
 * than hiding it.
 *
 * `stopPrice` is the stop AS AT ENTRY: the distance risk was sized from and what
 * `rMultiple` stays anchored to. A trailing or break-even rule moves the working stop
 * after entry, so a stopped-out long can legitimately show its exit marker above this
 * line. That gap is the truth of the trade, not a rendering bug — which is also why the
 * label must not be read as "where it exited".
 */
export function tradePriceLines(trade: BacktestTrade): PriceLine[] {
  const lines: PriceLine[] = [];
  const push = (kind: PriceLineKind, price: number | undefined, label: string): void => {
    if (price === undefined || !Number.isFinite(price)) return;
    lines.push({ kind, price, label });
  };

  push("entry", trade.entry, "Entry");
  push("stop", trade.stopPrice, "Stop at entry");
  push("target", trade.targetPrice, "Target");
  return lines;
}

/** Whether the drawn window is the window the run was tested over, and what to say if not. */
export interface ChartCoverage {
  /** True only when the served window covers the whole tested period. */
  complete: boolean;
  /** Ready to display as-is; `null` exactly when `complete`. */
  message: string | null;
  requestedFrom: string;
  requestedTo: string;
  servedFrom: string;
  servedTo: string;
}

/** Millisecond comparison, so `2024-01-01` and `2024-01-01T00:00:00Z` are not a mismatch. */
function isLater(a: string, b: string): boolean {
  const left = Date.parse(a);
  const right = Date.parse(b);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return left > right;
}

/**
 * The disclosure that stops the chart from implying the run covered a different period
 * than it did.
 *
 * A run stores the dates the trader ASKED for. The provider serves what it has, and
 * `clampedFrom` is how it says it could not reach as far back. Without this, a chart
 * starting three months into a two-year test looks like a two-year test — the axis is
 * correct and nothing on screen contradicts it — and the trader reads a metric computed
 * over bars that are not the ones in front of them.
 *
 * `notice` is passed through verbatim when present because it is already written for
 * display and is the provider-specific explanation; paraphrasing it here would produce two
 * differently-worded truths about the same clamp and drift from the copy shown elsewhere.
 * The composed sentences are only for the cases the provider did not narrate: a clamp with
 * no notice, or a window quietly served narrower at either end.
 */
export function describeChartCoverage(input: {
  /** The period the run is stored under — what the trader asked for. */
  periodStart: string;
  periodEnd: string;
  served: Pick<CandlesResponse, "from" | "to" | "clampedFrom" | "notice">;
}): ChartCoverage {
  const { periodStart, periodEnd, served } = input;
  const base = {
    requestedFrom: periodStart,
    requestedTo: periodEnd,
    servedFrom: served.clampedFrom ?? served.from,
    servedTo: served.to,
  };

  const startsLate = isLater(base.servedFrom, periodStart);
  const endsEarly = isLater(periodEnd, base.servedTo);
  const clamped = served.clampedFrom !== null;

  if (!clamped && !startsLate && !endsEarly) {
    return { ...base, complete: true, message: null };
  }

  if (served.notice !== null && served.notice.length > 0) {
    return { ...base, complete: false, message: served.notice };
  }

  const parts: string[] = [];
  if (clamped || startsLate) {
    parts.push(
      `starts at ${formatIso(base.servedFrom)} rather than the ${formatIso(periodStart)} this ` +
        `run was tested from`,
    );
  }
  if (endsEarly) {
    parts.push(`ends at ${formatIso(base.servedTo)} rather than ${formatIso(periodEnd)}`);
  }

  return {
    ...base,
    complete: false,
    message: `The price feed ${parts.join(", and ")}, so this chart shows less than the run covers.`,
  };
}
