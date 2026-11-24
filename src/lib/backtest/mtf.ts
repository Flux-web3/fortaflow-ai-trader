/**
 * Multi-timeframe support for the existing engine: building higher-timeframe bars from the
 * execution bars, and aligning them to the execution clock without lookahead.
 *
 * INFORMATION-AVAILABILITY MODEL (the whole point of this file)
 * The engine decides at the close of execution bar i and fills at bar i+1's open. A
 * higher-timeframe (HTF) bar is known only once it has closed. So for decision bar i the
 * visible HTF bar is the latest one whose close time is at or before bar i's close time —
 * never the bar that is still forming, and never one that closes later. `offset` steps a
 * further number of completed HTF bars back. There is no "developing bar" mode here.
 *
 * NO FABRICATION
 * HTF bars are built only from execution bars that exist. A period with genuinely missing
 * execution bars (outside an expected FX weekend closure) is marked incomplete, and an
 * incomplete HTF bar is never used for a decision: a rule that would read it is false on
 * that bar (counted and reported), exactly as if the data were not there — because it is
 * not. The period still forming at the end of the data is incomplete too.
 */
import type { Timeframe } from "../types";
import { expectedClosed, type MarketCalendar, periodStart, TIMEFRAMES } from "./calendar";
import type { Candle } from "../marketData/types";

export interface HtfBar {
  /** Period start (the bar's open time). */
  time: number;
  /** Period end: the instant the bar closes and becomes known. */
  closeTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Execution bars actually present / expected (expected excludes FX closure slots). */
  count: number;
  expected: number;
  complete: boolean;
}

export class MtfError extends Error {
  override name = "MtfError";
}

/**
 * The first instant after `start` that belongs to the next period, on the execution grid.
 * A scan rather than `start + duration`: calendar periods change length across DST (FX D1
 * and H4 follow New York time) and the weekly FX bar spans the closure. Each period is
 * scanned once, so the total cost is linear in the data.
 */
function periodEnd(start: number, tf: Timeframe, calendar: MarketCalendar, stepMs: number): number {
  let t = start + stepMs;
  while (periodStart(t, tf, calendar) === start) t += stepMs;
  return t;
}

/**
 * Aggregate execution candles into `tf` bars on `calendar`. Execution candles must be in
 * strictly increasing open time (the personal-data path excludes duplicates and out-of-order
 * bars before this point); anything else is refused rather than reordered.
 */
export function aggregate(
  candles: readonly Candle[],
  executionMs: number,
  tf: Timeframe,
  calendar: MarketCalendar,
): HtfBar[] {
  const htfMs = TIMEFRAMES[tf].durationMs;
  if (!(htfMs > executionMs) || htfMs % executionMs !== 0) {
    throw new MtfError(`${tf} cannot be built from ${executionMs / 60_000}-minute bars.`);
  }
  const out: HtfBar[] = [];
  let current: HtfBar | null = null;
  let prev = -Infinity;
  for (const c of candles) {
    const t = c[0];
    if (!(t > prev))
      throw new MtfError("Execution bars must be in strictly increasing time order.");
    prev = t;
    const start = periodStart(t, tf, calendar);
    if ((t - start) % executionMs !== 0) {
      throw new MtfError(
        `An execution bar at ${new Date(t).toISOString()} does not align to ${tf} boundaries.`,
      );
    }
    if (!current || current.time !== start) {
      if (current) out.push(current);
      const end = periodEnd(start, tf, calendar, executionMs);
      let expected = 0;
      for (let s = start; s < end; s += executionMs)
        if (!expectedClosed(s, calendar)) expected += 1;
      current = {
        time: start,
        closeTime: end,
        open: c[1],
        high: c[2],
        low: c[3],
        close: c[4],
        volume: c[5],
        count: 0,
        expected,
        complete: false,
      };
    }
    current.high = Math.max(current.high, c[2]);
    current.low = Math.min(current.low, c[3]);
    current.close = c[4];
    current.volume += current.count === 0 ? 0 : c[5];
    current.count += 1;
  }
  if (current) out.push(current);
  const lastClose = candles.length ? candles[candles.length - 1]![0] + executionMs : -Infinity;
  for (const bar of out) {
    // Expected 0 happens only for a period wholly inside a closure that still saw a bar.
    bar.complete = bar.expected > 0 && bar.count === bar.expected && bar.closeTime <= lastClose;
  }
  return out;
}

/**
 * For each execution bar i: the index of the latest HTF bar whose close is at or before
 * bar i's close, stepped back `offset` bars; -1 when there is none.
 */
export function alignAsOf(
  candles: readonly Candle[],
  executionMs: number,
  htf: readonly HtfBar[],
  offset = 0,
): Int32Array {
  const out = new Int32Array(candles.length).fill(-1);
  let j = -1;
  for (let i = 0; i < candles.length; i += 1) {
    const decisionClose = candles[i]![0] + executionMs;
    while (j + 1 < htf.length && htf[j + 1]!.closeTime <= decisionClose) j += 1;
    out[i] = j - offset;
  }
  return out;
}

export function htfCandles(htf: readonly HtfBar[]): Candle[] {
  return htf.map((b) => [b.time, b.open, b.high, b.low, b.close, b.volume]);
}
