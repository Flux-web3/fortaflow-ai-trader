/**
 * Records what happened to a backtest attempt (migration 0028): accepted, running at a stage,
 * then succeeded, failed or cancelled with a fixed reason word.
 *
 * Strictly best effort. A backtest must never fail, wait or change because its bookkeeping
 * did, so every call swallows its error; the reports are sent in order. With the build flag
 * off nothing is sent at all.
 */
import { getSupabase } from "@/lib/supabase/client";
import { BACKTEST_ATTEMPTS_ENABLED } from "@/lib/operations/flags";
import type { AttemptReason, AttemptStage } from "@/lib/backtest/runControl";
import type { Timeframe } from "@/lib/types";

export interface AttemptRecorder {
  begin(timeframe: Timeframe): void;
  stage(stage: AttemptStage, detail?: { provider?: string; bars?: number }): void;
  finish(
    state: "succeeded" | "failed" | "cancelled",
    detail: { reason?: AttemptReason; backtestId?: string },
  ): void;
}

type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<unknown>;

export function attemptRecorder(
  id: string,
  enabled = BACKTEST_ATTEMPTS_ENABLED,
  rpc: Rpc = (name, args) => getSupabase().rpc(name, args),
): AttemptRecorder {
  let queue: Promise<unknown> = Promise.resolve();
  const send = (name: string, args: Record<string, unknown>) => {
    if (!enabled) return;
    queue = queue.then(() => rpc(name, args)).catch(() => undefined);
  };
  return {
    begin: (timeframe) => send("begin_backtest_attempt", { p_id: id, p_timeframe: timeframe }),
    stage: (stage, detail) =>
      send("advance_backtest_attempt", {
        p_id: id,
        p_stage: stage,
        p_provider:
          detail?.provider === "binance" || detail?.provider === "yahoo" ? detail.provider : null,
        p_bars: detail?.bars ?? null,
      }),
    finish: (state, detail) =>
      send("finish_backtest_attempt", {
        p_id: id,
        p_state: state,
        p_reason: detail.reason ?? null,
        p_backtest_id: detail.backtestId ?? null,
      }),
  };
}
