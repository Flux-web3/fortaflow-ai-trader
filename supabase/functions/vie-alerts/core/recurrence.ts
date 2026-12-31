/**
 * FFB-096 / AC-VIE-14 recurrence: how often the same market has produced a qualified episode
 * for this user's alert rules before, and what each episode factually did.
 *
 * Counts are of distinct EPISODES (one alert each), never of evaluations, feed updates or
 * delivery attempts, so a sustained burst or a retried delivery cannot inflate them. Prior
 * outcomes are descriptive observations; nothing here is, or is converted into, a probability,
 * a hit rate or an expected return.
 */
import { turnoverNumber } from "./baseline.ts";
import { DAY_MS } from "./types.ts";

export interface PriorEpisode {
  id: string;
  episodeStartMs: number;
  lastWindowStartMs: number;
  windowCount: number;
  status: "open" | "expired" | "invalidated";
  closedAtMs: number | null;
  peakMultiple: number | null;
  /** The reference venue's close at the first and last qualifying windows (decimal strings). */
  referenceVenue: string | null;
  firstClose: string | null;
  lastClose: string | null;
  synthetic: boolean;
}

export interface Recurrence {
  last7Days: number;
  last14Days: number;
  last30Days: number;
  /** Most recent first; at most `limit` entries. */
  previous: {
    id: string;
    episodeStartMs: number;
    windowCount: number;
    status: PriorEpisode["status"];
    peakMultiple: number | null;
    /** Close-to-close change over the episode at the reference venue, percent; null if unknown. */
    priceChangePct: number | null;
    referenceVenue: string | null;
    synthetic: boolean;
  }[];
}

export function recurrenceOf(
  referenceStartMs: number,
  history: readonly PriorEpisode[],
  limit = 10,
): Recurrence {
  const prior = [...new Map(history.map((e) => [e.id, e])).values()]
    .filter((e) => e.episodeStartMs < referenceStartMs)
    .sort((a, b) => b.episodeStartMs - a.episodeStartMs);
  const within = (days: number) =>
    prior.filter((e) => e.episodeStartMs >= referenceStartMs - days * DAY_MS).length;
  return {
    last7Days: within(7),
    last14Days: within(14),
    last30Days: within(30),
    previous: prior.slice(0, limit).map((e) => {
      const a = turnoverNumber(e.firstClose);
      const b = turnoverNumber(e.lastClose);
      return {
        id: e.id,
        episodeStartMs: e.episodeStartMs,
        windowCount: e.windowCount,
        status: e.status,
        peakMultiple: e.peakMultiple,
        priceChangePct: a !== null && b !== null && a > 0 ? ((b - a) / a) * 100 : null,
        referenceVenue: e.referenceVenue,
        synthetic: e.synthetic,
      };
    }),
  };
}
