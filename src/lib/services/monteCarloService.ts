import type { MonteCarloSimulation, StreakAnalysis } from "@/lib/types";
import { runMonteCarlo } from "@/lib/analysis/montecarlo";
import { buildStreakAnalysis } from "@/lib/analysis/probability";
import { backtestService } from "@/lib/services/backtestService";
import { storedRunSameBar, type SameBarDisclosure } from "@/lib/backtest/sameBar";

/**
 * Monte Carlo and streak probabilities for one backtest.
 *
 * Derived on read, never stored — the same shape as stressTestService, and for the same
 * reason: the input is the run's trade rows, so recomputing costs one query and can never
 * disagree with the trades a user is looking at on the results page. The simulation is
 * deterministic in the backtest id (see the seeding note in lib/analysis/montecarlo.ts),
 * so caching it would buy nothing that react-query's own cache does not already.
 *
 * Everything runs in the tab, like the backtest engine itself. Ten thousand paths over a
 * few hundred trades is tens of millions of arithmetic operations, which is a few hundred
 * milliseconds; if runs grow into the thousands of trades this is the function to move
 * behind a worker, and the engine in lib/analysis is pure so that stays a change here.
 */

/**
 * The three answers the page can get, as a discriminated union rather than an optional
 * simulation.
 *
 * "missing" and "empty" are genuinely different states and the trader needs to be told
 * which one they are in: a deleted or mistyped run is not the same problem as a completed
 * run that took no trades, and the action that fixes each is different.
 */
export type MonteCarloReport =
  | { state: "missing" }
  | { state: "empty"; strategyName: string; strategyVersion: string }
  | {
      state: "ready";
      simulation: MonteCarloSimulation;
      streaks: StreakAnalysis;
      /** Decision A + E: how many of the resampled trades the stop-first same-bar rule decided. */
      sameBar: SameBarDisclosure;
    };

export const monteCarloService = {
  async report(backtestId: string): Promise<MonteCarloReport> {
    const backtest = await backtestService.get(backtestId);
    if (!backtest) return { state: "missing" };

    const simulation = runMonteCarlo(backtest);
    const streaks = buildStreakAnalysis(backtest.trades.map((trade) => trade.rMultiple));

    // Both engines refuse the same inputs — a run with no trades, or no starting balance
    // and risk percentage to size them against — but they are checked separately so a
    // future change to one cannot leave the page rendering half a result.
    if (!simulation || !streaks) {
      return {
        state: "empty",
        strategyName: backtest.strategyName,
        strategyVersion: backtest.strategyVersion,
      };
    }

    return { state: "ready", simulation, streaks, sameBar: storedRunSameBar(backtest) };
  },
};
