/**
 * What the compare page is allowed to say about which run is ahead.
 *
 * Presentation only. The ranking itself (`comparisonService.score` / `.verdict`) is shared
 * logic and is read here, never changed. These helpers decide what the page shows from it:
 *
 * - A run with no trades has nothing to rank. `score` shrinks a thin sample toward zero, so a
 *   zero-trade run scores exactly 0 and any run with a positive score "beats" it: a winner
 *   produced by an absence of data. The page shows no leader and says why.
 * - Runs that score level are a tie. The verdict still names whichever one the sort happened
 *   to put first, so the page shows the tie instead of that name.
 * - In the metric matrix a value is "best" only against at least one other run that has
 *   trades, and two values that print the same are tied, even if they differ past the shown
 *   precision: the reader can only compare what is printed.
 */

export interface RankableRun {
  id: string;
  name: string;
  totalTrades: number;
  score: number;
}

export type RankingState =
  /** At least one run has no trades, so nothing is ranked. */
  | { kind: "no-trades"; withoutTrades: string[] }
  /** Two or more runs share the top score. */
  | { kind: "tie"; tied: string[] }
  /** One run leads. `provisional` when the smallest sample is under the meaningful floor. */
  | { kind: "ranked"; winnerId: string; provisional: boolean };

/** Scores are sums of rounded-ish floats; anything closer than this is the same score. */
const SCORE_EPSILON = 1e-6;

export function rankingState(runs: RankableRun[], meaningfulSample: number): RankingState {
  const withoutTrades = runs.filter((run) => run.totalTrades <= 0).map((run) => run.name);
  if (withoutTrades.length) return { kind: "no-trades", withoutTrades };

  const top = Math.max(...runs.map((run) => run.score));
  const leaders = runs.filter((run) => Math.abs(run.score - top) < SCORE_EPSILON);
  if (leaders.length > 1) return { kind: "tie", tied: leaders.map((run) => run.name) };

  const smallest = Math.min(...runs.map((run) => run.totalTrades));
  return { kind: "ranked", winnerId: leaders[0]!.id, provisional: smallest < meaningfulSample };
}

export type CellMark = "best" | "tied" | null;

export interface MatrixCell {
  num: number;
  /** The value as printed in the matrix. */
  display: string;
  /** False for runs with no trades: their figures are placeholders, not results. */
  ranked: boolean;
}

/**
 * Marks the best value in one matrix row.
 *
 * Nothing is marked unless at least two runs with trades are in the row: "best" of one is
 * not a comparison. When several runs print the leading value they are all "tied".
 */
export function markRow(cells: MatrixCell[], higherIsBetter: boolean): CellMark[] {
  const eligible = cells
    .map((cell, index) => ({ ...cell, index }))
    .filter((cell) => cell.ranked && !Number.isNaN(cell.num));
  if (eligible.length < 2) return cells.map(() => null);

  const lead = eligible.reduce((a, b) =>
    higherIsBetter ? (b.num > a.num ? b : a) : b.num < a.num ? b : a,
  );
  const leaders = new Set(
    eligible.filter((cell) => cell.display === lead.display).map((cell) => cell.index),
  );
  const mark: CellMark = leaders.size > 1 ? "tied" : "best";
  return cells.map((_, index) => (leaders.has(index) ? mark : null));
}

/** "A", "A and B", "A, B and C". */
export function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}
