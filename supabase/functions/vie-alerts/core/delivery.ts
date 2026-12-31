/**
 * In-app delivery decisions. In-app is the only channel FFR-070 / FFB-098 approves today
 * ("re-use approved notification services"); email, Web Push, SMS and Telegram are absent on
 * purpose and the database refuses any other channel value.
 *
 * Retries are bounded and idempotent: one delivery row per (event, channel), at most
 * MAX_ATTEMPTS attempts with exponential backoff, and every attempt's failure reason kept.
 */
export const MAX_ATTEMPTS = 5;
export const BASE_BACKOFF_MS = 30_000;

/** Backoff before attempt `attempt + 1` (attempt counts from 1). Capped at 30 minutes. */
export const backoffMs = (attempt: number): number =>
  Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1), 30 * 60_000);

export type DeliveryVerdict =
  | { kind: "deliver" }
  | { kind: "suppress"; reason: "quiet_window" | "expired" | "rule_disabled" | "event_closed" };

/** Minutes are UTC minutes-of-day. A window may wrap midnight (start > end). */
export function inQuietWindow(nowMs: number, start: number | null, end: number | null): boolean {
  if (start === null || end === null || start === end) return false;
  const m = Math.floor((nowMs % 86_400_000) / 60_000);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

export function deliveryVerdict(input: {
  nowMs: number;
  eventStatus: "open" | "expired" | "invalidated";
  expiresAtMs: number;
  ruleEnabled: boolean;
  quietStartMinute: number | null;
  quietEndMinute: number | null;
}): DeliveryVerdict {
  if (!input.ruleEnabled) return { kind: "suppress", reason: "rule_disabled" };
  if (input.eventStatus === "expired" || input.expiresAtMs <= input.nowMs)
    return { kind: "suppress", reason: "expired" };
  if (input.eventStatus !== "open") return { kind: "suppress", reason: "event_closed" };
  if (inQuietWindow(input.nowMs, input.quietStartMinute, input.quietEndMinute))
    return { kind: "suppress", reason: "quiet_window" };
  return { kind: "deliver" };
}
