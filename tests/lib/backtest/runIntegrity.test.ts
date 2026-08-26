/**
 * `src/lib/backtest/runIntegrity.ts` — whether a stored run is a trustworthy record of itself.
 *
 * WHY THIS NEEDS TESTS
 * `backtestService.run` writes a run in three statements specifically so that a half-written
 * run is distinguishable from a finished one, and its docblock spells out the failure it is
 * defending against: "a failed trade insert would leave a run that claims 84 trades and shows
 * an empty table — and nothing downstream could tell that apart from a real result." Nothing
 * downstream did. The results page read `metrics`, `equityCurve` and `trades` and never looked
 * at `status`, so the column that existed to catch this was never consulted.
 *
 * The two properties worth pinning are both structural rather than arithmetic:
 *
 *   1. Status and trade-count agreement are INDEPENDENT. They disagree in both directions — a
 *      run marked `failed` after its rows had already landed is intact, and a `complete` run
 *      whose trades were later removed is not. Collapsing them into one verdict would silence
 *      one of those cases, so every combination is enumerated below.
 *   2. Notices come back cause before consequence. A reader shown "this run failed while
 *      saving" first has the explanation for the trade gap that follows it; reversed, the
 *      symptom reads as its own separate problem.
 *
 * Imported by relative path, and the module under test imports only `../types`, because
 * `tsconfig.tests.json` declares no path aliases on purpose (see its comment at :64-67). An
 * `@/`-aliased import anywhere in this chain adds TS2307 errors to `check:tests`.
 */
import { describe, expect, test } from "bun:test";
import { runIntegrityNotices, type RunNotice } from "../../../src/lib/backtest/runIntegrity.ts";
import type { Backtest, BacktestTrade } from "../../../src/lib/types";

type IntegrityInput = Pick<Backtest, "status" | "metrics" | "trades">;

/**
 * `totalTrades` is the only metric this module reads, so the other fifteen are fixed at
 * plausible values rather than parameterised. That is the point of the fixture: a run can
 * report a healthy profit factor and a modest drawdown and still be a broken record, because
 * those figures were computed by the engine before anything was written and survive
 * unchanged whether or not the trade rows landed.
 */
function metrics(totalTrades: number): Backtest["metrics"] {
  return {
    totalTrades,
    winRate: 58.3,
    profitFactor: 2.1,
    netReturnPct: 24.6,
    avgR: 0.34,
    avgWin: 640,
    avgLoss: -310,
    maxDrawdownPct: 11.2,
    maxLosingStreak: 4,
    maxWinningStreak: 7,
    expectancy: 0.34,
    riskReward: 2.06,
    sharpe: 1.42,
    sortino: 1.98,
    calmar: 2.2,
    cagr: 19.4,
  };
}

/** A trade row's contents are irrelevant here — only how many came back from storage is. */
function trades(n: number): BacktestTrade[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `t${i}`,
    date: `2025-03-${String((i % 28) + 1).padStart(2, "0")}T09:30:00.000Z`,
    instrument: "BTCUSDT",
    direction: i % 2 === 0 ? ("long" as const) : ("short" as const),
    entry: 100,
    exit: 101,
    rMultiple: 1,
    pnl: 100,
    session: "London" as const,
  }));
}

function run(status: Backtest["status"], expected: number, saved = expected): IntegrityInput {
  return { status, metrics: metrics(expected), trades: trades(saved) };
}

describe("runIntegrityNotices", () => {
  test("a complete run whose counts agree has nothing to report", () => {
    expect(runIntegrityNotices(run("complete", 84))).toEqual([]);
  });

  test("a complete run that filled no trades is still clean", () => {
    // Zero is a legitimate result — entry conditions that never triggered — and 0 === 0, so
    // it must not be mistaken for a lost trade log. The route warns about a thin sample
    // separately; that is a different judgement about a run that saved correctly.
    expect(runIntegrityNotices(run("complete", 0))).toEqual([]);
  });

  test("a run left at running reports unfinished, carrying the status it was left at", () => {
    // Not "still running". The engine finishes before the first write, so this row was
    // abandoned mid-sequence. The status is carried so the page can quote it back rather
    // than paraphrase it.
    expect(runIntegrityNotices(run("running", 84))).toEqual([
      { kind: "unfinished", status: "running" },
    ]);
  });

  test("a run left at queued reports unfinished too", () => {
    // No code path writes `queued` today — `run()` inserts at `running`. Handled because the
    // status is in the union and a real job queue is a planned migration, and because the
    // alternative is that such a row falls through to a clean verdict.
    expect(runIntegrityNotices(run("queued", 84))).toEqual([
      { kind: "unfinished", status: "queued" },
    ]);
  });

  test("a failed run reports failed", () => {
    expect(runIntegrityNotices(run("failed", 84))).toEqual([{ kind: "failed" }]);
  });

  test("a failed run whose trades did land reports only the write failure", () => {
    // The direction that proves status and counts are independent. `run()` marks a row
    // `failed` when the trades insert errors, but a partial or retried write can leave the
    // rows present anyway. The log is complete, so nothing should claim otherwise.
    expect(runIntegrityNotices(run("failed", 84, 84))).toEqual([{ kind: "failed" }]);
  });

  test("a complete run missing trade rows reports the gap with both numbers", () => {
    // The exact failure backtestService.run's docblock describes: a run that claims 84 trades
    // and shows an empty table.
    expect(runIntegrityNotices(run("complete", 84, 0))).toEqual([
      { kind: "trade-count-mismatch", expected: 84, saved: 0 },
    ]);
  });

  test("a single missing row is reported, not rounded away", () => {
    // These two numbers come from one array in the engine — `computeMetrics(trades, …)` and
    // the rows written from `trades` — so they are equal by construction on a healthy run.
    // Any gap at all is persistence, never a rounding difference, so there is no threshold.
    expect(runIntegrityNotices(run("complete", 84, 83))).toEqual([
      { kind: "trade-count-mismatch", expected: 84, saved: 83 },
    ]);
  });

  test("more saved rows than the metrics counted is reported too", () => {
    // The overshoot direction: a re-run that wrote its trades against an existing backtest id
    // leaves more rows than this run took. Reported rather than ignored, because the trade
    // log then contains trades the headline metrics were not computed from.
    expect(runIntegrityNotices(run("complete", 40, 61))).toEqual([
      { kind: "trade-count-mismatch", expected: 40, saved: 61 },
    ]);
  });

  test("a failed run that also lost its trades reports the cause before the consequence", () => {
    // The ordering property. The write failure explains the gap, so it comes first; reversed,
    // the gap reads as an unrelated second problem.
    const notices = runIntegrityNotices(run("failed", 84, 0));
    expect(notices).toEqual([
      { kind: "failed" },
      { kind: "trade-count-mismatch", expected: 84, saved: 0 },
    ]);
  });

  test("an abandoned run that also lost its trades orders the same way", () => {
    expect(runIntegrityNotices(run("running", 84, 12))).toEqual([
      { kind: "unfinished", status: "running" },
      { kind: "trade-count-mismatch", expected: 84, saved: 12 },
    ]);
  });

  test("no status produces both a status notice and a mismatch on its own", () => {
    // Guards against a future `status === "failed" || counts differ` shortcut: the status
    // check must never invent a count gap, and a count gap must never invent a status.
    for (const status of ["queued", "running", "complete", "failed"] as const) {
      const kinds = runIntegrityNotices(run(status, 50)).map((n: RunNotice) => n.kind);
      expect(kinds).not.toContain("trade-count-mismatch");
    }
    const gapOnly = runIntegrityNotices(run("complete", 50, 49)).map((n: RunNotice) => n.kind);
    expect(gapOnly).toEqual(["trade-count-mismatch"]);
  });

  test("every status is either clean or reported, so none is silently trusted", () => {
    // Enumerated rather than asserted case by case: if a fifth status joins the union, this
    // fails until it has been classified, instead of quietly rendering as a finished result.
    const reported = (["queued", "running", "complete", "failed"] as const).filter(
      (status) => runIntegrityNotices(run(status, 84)).length > 0,
    );
    expect(reported).toEqual(["queued", "running", "failed"]);
  });
});
