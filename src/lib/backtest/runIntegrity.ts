import type { Backtest } from "../types";

/**
 * Whether a stored run is a trustworthy record of itself.
 *
 * `backtestService.run` writes a run in three statements, and its own docblock says why:
 * the row is inserted as `running`, the trades are written, and only then is it marked
 * `complete`. "Writing it as `complete` up front would be one round trip cheaper, but a
 * failed trade insert would leave a run that claims 84 trades and shows an empty table —
 * and nothing downstream could tell that apart from a real result."
 *
 * Nothing downstream told them apart. The results page read `metrics`, `equityCurve` and
 * `trades` and never looked at `status`, so a run whose trade insert failed rendered as a
 * finished result: 84 trades in the headline, an equity curve drawn from the engine's own
 * output, and a trade log with nothing in it. The status column was doing its job; the page
 * was not reading it.
 *
 * Two independent things can be wrong, which is why this returns a list rather than one
 * verdict. The status says whether the write sequence completed. The trade counts say
 * whether the log survived it — and they can disagree with the status in both directions:
 * a run marked `failed` after its rows had already landed is intact, and a `complete` run
 * whose trades were later removed is not.
 */
export type RunNotice =
  /**
   * The run was never marked `complete`. The engine runs to completion before the first
   * write, so the numbers on such a row were computed normally — what is unproven is
   * whether everything after the insert landed.
   *
   * Deliberately not treated as "still running". There is no worker and no queue: a run
   * happens synchronously inside the request that asked for it, so a row sitting at
   * `running` is not in progress, it is abandoned. Polling it would never resolve.
   */
  | { kind: "unfinished"; status: "queued" | "running" }
  /** The app caught a write failure and recorded it. Something after the insert did not land. */
  | { kind: "failed" }
  /**
   * `metrics.totalTrades` and the number of stored trade rows disagree.
   *
   * These come from one array in the engine — `computeMetrics(trades, …)` and the rows
   * written from `trades` — so on a healthy run they are equal by construction and any gap
   * is missing or extra persistence, never a rounding difference. Both numbers are carried
   * so the page can name the gap instead of hinting at it.
   */
  | { kind: "trade-count-mismatch"; expected: number; saved: number };

/**
 * Ordered cause before consequence: a reader who sees "this run failed to save" first has
 * the explanation for the trade gap reported after it, whereas the reverse order presents
 * the symptom as though it were its own separate problem.
 */
export function runIntegrityNotices(
  backtest: Pick<Backtest, "status" | "metrics" | "trades">,
): RunNotice[] {
  const notices: RunNotice[] = [];

  if (backtest.status === "queued" || backtest.status === "running") {
    notices.push({ kind: "unfinished", status: backtest.status });
  }
  if (backtest.status === "failed") notices.push({ kind: "failed" });

  const expected = backtest.metrics.totalTrades;
  const saved = backtest.trades.length;
  if (expected !== saved) notices.push({ kind: "trade-count-mismatch", expected, saved });

  return notices;
}
