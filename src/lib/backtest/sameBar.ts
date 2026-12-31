/**
 * Same-bar stop/target disclosure (owner decision A + E, 19 Dec 2026).
 *
 * When one bar's range touches both a trade's stop and its target, bar data cannot say which
 * came first. Fill model fm-1 keeps its conservative rule (rule `same-bar-ambiguity`: the stop
 * fills first) and records those exits as `stop-same-bar-as-target`. Option A keeps that rule
 * unchanged, so every stored run still reproduces exactly. Option E says how many trades the
 * rule decided, wherever results are read: the report, stress scenarios, Monte Carlo and
 * Strategy DNA.
 *
 * The count is read from what the engine recorded on each trade (`exitReason`, or for a stored
 * run `diagnostics.tradeDetails`). It is never re-derived from bars. A stored run without
 * per-trade exit reasons is reported as NOT RECORDED, never as zero. The alternative ordering
 * is never computed here and presented as a result: what it would change needs lower-timeframe
 * data, which is the later resolution step.
 */
import { FILL_MODEL_VERSION } from "./fillModel";

export const SAME_BAR_EXIT_REASON = "stop-same-bar-as-target";

export interface SameBarDisclosure {
  /** Trades the stop-first rule decided, among the trades whose exit reason is recorded. */
  affected: number;
  /** Trades whose exit reason is recorded: the base of the count. */
  total: number;
  /** affected / total × 100, or null when there is nothing to divide by. */
  sharePct: number | null;
  /** Trades whose exit reason was not recorded (runs from before tradeDetails existed). */
  unrecorded: number;
}

/** From counts already taken (a stress scenario's metrics carry the count, not the trades). */
export const sameBarFromCounts = (
  affected: number,
  total: number,
  unrecorded = 0,
): SameBarDisclosure => make(affected, total, unrecorded);

function make(affected: number, total: number, unrecorded: number): SameBarDisclosure {
  return {
    affected,
    total,
    sharePct: total ? (affected / total) * 100 : null,
    unrecorded,
  };
}

/** From trades that carry their exit reason (an engine result). */
export function sameBarDisclosure(trades: readonly { exitReason: string }[]): SameBarDisclosure {
  return make(trades.filter((t) => t.exitReason === SAME_BAR_EXIT_REASON).length, trades.length, 0);
}

/**
 * From a stored run. Its trade rows do not carry the exit reason; the run's diagnostics do,
 * one entry per trade. If that list is missing or does not cover every trade, the count is
 * not stated at all rather than stated from a partial list.
 */
export function storedRunSameBar(run: {
  trades: readonly unknown[];
  diagnostics?: { tradeDetails?: readonly { exitReason: string }[] } | null;
}): SameBarDisclosure {
  const details = run.diagnostics?.tradeDetails;
  if (!details || details.length !== run.trades.length) return make(0, 0, run.trades.length);
  return sameBarDisclosure(details);
}

export function combineSameBar(parts: readonly SameBarDisclosure[]): SameBarDisclosure {
  return make(
    parts.reduce((n, p) => n + p.affected, 0),
    parts.reduce((n, p) => n + p.total, 0),
    parts.reduce((n, p) => n + p.unrecorded, 0),
  );
}

const trades = (n: number) => `${n} ${n === 1 ? "trade" : "trades"}`;

/** "3 of 120 trades (2.5%)": one decimal, so a small share is never rounded to 0%. */
export function sameBarCountText(d: SameBarDisclosure): string {
  if (d.sharePct === null) return trades(0);
  return `${d.affected} of ${trades(d.total)} (${d.sharePct.toFixed(1)}%)`;
}

/**
 * The sentence shown beside a result. `scope` names the trades: "this run", "the baseline",
 * "the trades resampled here", "the pooled trades".
 */
export function sameBarSentence(d: SameBarDisclosure, scope = "this run"): string {
  const missing =
    d.unrecorded > 0
      ? ` ${trades(d.unrecorded)} come from runs saved before exit reasons were recorded, so ` +
        `whether the rule decided any of them is not known; run those tests again to count them.`
      : "";
  if (d.total === 0 && d.unrecorded > 0) {
    return (
      `Exit reasons were not recorded for ${scope}, so how many trades the stop-first ` +
      `same-bar rule decided cannot be stated. Run the test again to get the count.`
    );
  }
  if (d.total === 0) return `No trades in ${scope}, so the same-bar rule decided nothing.`;
  if (d.affected === 0) {
    return (
      `No trade in ${scope} closed on a bar that reached both its stop and its target, so the ` +
      `same-bar rule decided nothing.` +
      missing
    );
  }
  return (
    `${sameBarCountText(d)} in ${scope} closed on a bar that reached both the stop and the ` +
    `target. Bar data cannot show which came first, so the stop was assumed to fill first ` +
    `(fill model ${FILL_MODEL_VERSION}, the conservative reading). Had the target filled first, ` +
    `those trades would have closed at the target instead; the results shown do not include ` +
    `that alternative.` +
    missing
  );
}
