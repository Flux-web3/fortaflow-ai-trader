/**
 * FFB-023: the limits, the cancellation and the failure vocabulary of one backtest attempt.
 *
 * Nothing here touches the engine. It decides whether a run may start, when to stop waiting
 * for it, and what to call the way it ended.
 *
 * WHERE THE NUMBERS COME FROM. Neither is a service target:
 *  - MAX_REQUEST_BARS is the ceiling the Binance reader already has (200 pages of 1000 bars,
 *    supabase/functions/market-data/binance.ts). Past it the reader stops and returns the
 *    EARLIER part of the window, which used to be stored as a run of the whole period.
 *  - PRICE_REQUEST_TIMEOUT_MS is the longest Supabase keeps an idle edge-function request
 *    open; waiting longer cannot produce an answer.
 * Tighter targets need the owner's approval of the measured baseline (NAC-003.3).
 */
import type { Timeframe } from "../types";
import { TIMEFRAMES } from "./calendar";

export const MAX_REQUEST_BARS = 200_000;
export const PRICE_REQUEST_TIMEOUT_MS = 150_000;

/** The words migration 0028 accepts. Keep the two lists equal (tests/backtest/runControl). */
export const ATTEMPT_REASONS = [
  "cancelled_by_user",
  "provider_timeout",
  "provider_rate_limited",
  "provider_error",
  "provider_incomplete",
  "window_too_large",
  "not_eligible",
  "engine_rejected",
  "save_failed",
  "network",
  "unknown",
] as const;
export type AttemptReason = (typeof ATTEMPT_REASONS)[number];
export type AttemptStage = "data" | "replay" | "save";

/** A failure whose cause is known. `message` is written for the trader. */
export class RunFailure extends Error {
  override readonly name = "RunFailure";
  constructor(
    readonly reason: AttemptReason,
    message: string,
    /** True when a row for this run may exist in the library, incomplete. */
    readonly partlySaved = false,
    /** True when running again with the same id can finish that row. */
    readonly resumable = partlySaved,
  ) {
    super(message);
  }
}

export const cancelled = () => new RunFailure("cancelled_by_user", "Backtest cancelled.");

export function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw cancelled();
}

/** Bars a window can hold at most, ignoring market closures. */
export function requestedBars(timeframe: Timeframe, from: string, to: string): number {
  const span = Date.parse(to) - Date.parse(from);
  return Number.isFinite(span) && span > 0 ? Math.ceil(span / TIMEFRAMES[timeframe].durationMs) : 0;
}

/**
 * Only a round-the-clock market served in pages can reach the ceiling; the FX/index provider
 * answers in one response and clamps the start itself, which the run already discloses.
 */
export function assertWindowWithinLimit(
  instrument: string,
  timeframe: Timeframe,
  from: string,
  to: string,
  isPaged: boolean,
): void {
  if (!isPaged) return;
  const bars = requestedBars(timeframe, from, to);
  if (bars <= MAX_REQUEST_BARS) return;
  const days = Math.floor((MAX_REQUEST_BARS * TIMEFRAMES[timeframe].durationMs) / 86_400_000);
  throw new RunFailure(
    "window_too_large",
    `${instrument} on ${timeframe} over this period is about ${bars.toLocaleString("en-US")} bars, ` +
      `more than the ${MAX_REQUEST_BARS.toLocaleString("en-US")} one run can load. ` +
      `Shorten the period to ${days} days or less, or choose a coarser timeframe.`,
  );
}

/**
 * The same ceiling, checked on what came back: a response holding the maximum number of bars
 * and ending more than one bar before the period does was cut short.
 */
export function assertNotCutShort(
  candles: readonly (readonly [number, ...number[]])[],
  timeframe: Timeframe,
  to: string,
  now = Date.now(),
): void {
  const last = candles[candles.length - 1];
  if (!last || candles.length < MAX_REQUEST_BARS) return;
  const end = Math.min(Date.parse(to), now);
  if (last[0] + 2 * TIMEFRAMES[timeframe].durationMs < end) {
    throw new RunFailure(
      "provider_incomplete",
      "The price provider returned only the first part of this period, so the run was stopped " +
        "rather than reported as covering all of it. Shorten the period and try again.",
    );
  }
}

/** Settle with `work`, or fail when the trader cancels or the deadline passes, whichever is first. */
export function withDeadline<T>(
  work: Promise<T>,
  options: { signal?: AbortSignal | undefined; timeoutMs?: number },
): Promise<T> {
  const { signal, timeoutMs = PRICE_REQUEST_TIMEOUT_MS } = options;
  if (signal?.aborted) {
    work.catch(() => undefined);
    return Promise.reject(cancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      stop();
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      stop();
      reject(
        new RunFailure(
          "provider_timeout",
          "The price provider did not answer in time. Nothing was saved. Try again shortly, or " +
            "choose a shorter period.",
        ),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error as Error);
      },
    );
  });
}

/** Name a failure. Only a RunFailure states its cause; the stage says the rest. */
export function reasonOf(error: unknown, stage: AttemptStage): AttemptReason {
  if (error instanceof RunFailure) return error.reason;
  if (error instanceof Error && error.name === "BacktestError") return "engine_rejected";
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "network";
  if (stage === "data") {
    return error instanceof Error && /rate.limit/i.test(error.message)
      ? "provider_rate_limited"
      : "provider_error";
  }
  return stage === "save" ? "save_failed" : "unknown";
}
