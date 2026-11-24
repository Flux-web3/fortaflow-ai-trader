/**
 * Normalised timeframes and market calendars for multi-timeframe strategies.
 *
 * A timeframe is not just a duration. Its bars start on boundaries that depend on the
 * market's calendar:
 *   - crypto (24/7): UTC-aligned; D1 starts at 00:00 UTC; W1 starts Monday 00:00 UTC.
 *   - FX (OTC, 24/5): the trading day rolls at 17:00 America/New_York (DST-aware), so D1
 *     and H4 bars start on that roll, W1 starts Sunday 17:00 New York, and the weekly
 *     closure (Fri 17:00 → Sun 17:00 New York) is an expected absence, never missing data.
 * Sub-hour and hourly boundaries are clock-aligned (New York's UTC offset is whole hours).
 */
import { isFxMarketClosed } from "../../vie/fx";
import type { Timeframe } from "../../types";

export type MarketCalendar = "crypto-utc" | "fx-newyork";

export interface TimeframeInfo {
  timeframe: Timeframe;
  unit: "minute" | "hour" | "day" | "week";
  /** Nominal duration. Calendar-aware boundaries can make a real bar shorter (closures). */
  durationMs: number;
  label: string;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const TIMEFRAMES: Readonly<Record<Timeframe, TimeframeInfo>> = Object.freeze({
  M1: { timeframe: "M1", unit: "minute", durationMs: MIN, label: "1 minute" },
  M5: { timeframe: "M5", unit: "minute", durationMs: 5 * MIN, label: "5 minutes" },
  M15: { timeframe: "M15", unit: "minute", durationMs: 15 * MIN, label: "15 minutes" },
  M30: { timeframe: "M30", unit: "minute", durationMs: 30 * MIN, label: "30 minutes" },
  H1: { timeframe: "H1", unit: "hour", durationMs: HOUR, label: "1 hour" },
  H4: { timeframe: "H4", unit: "hour", durationMs: 4 * HOUR, label: "4 hours" },
  D1: { timeframe: "D1", unit: "day", durationMs: DAY, label: "1 day" },
  W1: { timeframe: "W1", unit: "week", durationMs: 7 * DAY, label: "1 week" },
});

export const TIMEFRAME_ORDER: readonly Timeframe[] = [
  "M1",
  "M5",
  "M15",
  "M30",
  "H1",
  "H4",
  "D1",
  "W1",
];

export function timeframeFromMs(ms: number): Timeframe | null {
  return TIMEFRAME_ORDER.find((tf) => TIMEFRAMES[tf].durationMs === ms) ?? null;
}

export function isCoarser(a: Timeframe, b: Timeframe): boolean {
  return TIMEFRAMES[a].durationMs > TIMEFRAMES[b].durationMs;
}

export function calendarFor(productType: string): MarketCalendar {
  return productType === "fx_spot" ? "fx-newyork" : "crypto-utc";
}

const nyParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
  weekday: "short",
});

/** New York's offset from UTC at `t`, in ms (negative: NY is behind UTC). */
function nyOffsetMs(t: number): number {
  const p = Object.fromEntries(nyParts.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(
    Number(p["year"]),
    Number(p["month"]) - 1,
    Number(p["day"]),
    Number(p["hour"]),
    Number(p["minute"]),
  );
  return asUtc - Math.floor(t / MIN) * MIN;
}

/**
 * The start of the `timeframe` bar that contains instant `t`, on `calendar`.
 *
 * FX D1/H4/W1 are aligned to the 17:00 New York roll: the trading day "D" runs from
 * 17:00 NY on D-1 to 17:00 NY on D, and H4 bars start at 17:00, 21:00, 01:00, 05:00,
 * 09:00 and 13:00 New York time.
 */
export function periodStart(t: number, timeframe: Timeframe, calendar: MarketCalendar): number {
  const info = TIMEFRAMES[timeframe];
  if (calendar === "crypto-utc" || info.unit === "minute" || timeframe === "H1") {
    if (timeframe === "W1") {
      const dayStart = Math.floor(t / DAY) * DAY;
      const weekday = (new Date(dayStart).getUTCDay() + 6) % 7; // Monday = 0
      return dayStart - weekday * DAY;
    }
    return Math.floor(t / info.durationMs) * info.durationMs;
  }
  // FX: work in "shifted New York time" where the 17:00 roll is midnight.
  const offset = nyOffsetMs(t);
  const shifted = t + offset + 7 * HOUR; // 17:00 NY -> 00:00
  let start: number;
  if (timeframe === "W1") {
    const dayStart = Math.floor(shifted / DAY) * DAY;
    const weekday = new Date(dayStart).getUTCDay(); // shifted Sunday-17:00 roll = Monday 00:00
    const sinceMonday = (weekday + 6) % 7;
    start = dayStart - sinceMonday * DAY;
  } else {
    start = Math.floor(shifted / info.durationMs) * info.durationMs;
  }
  // Undo the shift with the offset in force at the boundary itself (DST-correct).
  const approx = start - offset - 7 * HOUR;
  return start - nyOffsetMs(approx) - 7 * HOUR;
}

/** Whether a bar of `exec` duration starting at `t` lies inside an expected market closure. */
export function expectedClosed(t: number, calendar: MarketCalendar): boolean {
  return calendar === "fx-newyork" && isFxMarketClosed(t);
}
