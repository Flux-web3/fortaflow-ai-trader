import type { StreakAnalysis, StreakLadderRow } from "@/lib/types";

/**
 * Losing-streak probability, computed exactly rather than simulated.
 *
 * The question this answers is the one traders actually ask after a bad week: "was
 * that normal?" A seven-loss run feels like a broken strategy and is, for most win
 * rates over most sample sizes, completely ordinary. Nothing else in the app can tell
 * them that, so a trader looking at a losing streak has only the streak to go on.
 *
 * Everything here treats trades as independent draws at a fixed loss rate. That is a
 * real simplification and it is stated in the UI rather than hidden: if a strategy's
 * losses cluster — the same regime punishing it repeatedly — the true chance of a long
 * run is HIGHER than these figures, so the numbers are the optimistic bound. The
 * block-bootstrap variant in montecarlo.ts exists to give the pessimistic one, which
 * is why the two belong on the same page.
 *
 * Exact dynamic programming is used in preference to resampling because the
 * probabilities involved are small and the tail is the whole point. A 10,000-path
 * simulation resolves a 1-in-5,000 event as "0 or 1 occurrences", which is not a
 * probability estimate, and the DP is O(trades × length) — cheap enough that there is
 * nothing to trade away.
 */

/** Below this the mass is not worth a row in a table a human reads. */
const NEGLIGIBLE = 0.0005;

/**
 * Ceiling on the streak length the survival curve will track.
 *
 * Bounds the work, since building the curve costs O(trades × length²) overall. Reaching
 * it takes a loss rate high enough — very roughly 95%+ — that the strategy has no edge
 * left to analyse, and in that case the mean worst streak below is a lower bound rather
 * than an exact figure. That trade is deliberate: a page that takes several seconds to
 * render is a worse failure than an understated statistic about a strategy that loses
 * nineteen times out of twenty.
 */
const MAX_TRACKED_STREAK = 250;

/**
 * Probability of at least one run of `length` consecutive losses in `trades` trials.
 *
 * Forward DP over "how many losses in a row am I currently on", with the run being
 * reached as an absorbing state. `alive[j]` is the probability of having survived this
 * far with a current run of exactly j losses; the answer is whatever probability mass
 * has left that vector by the end.
 *
 * Each step is a shift-right — a run of j becomes a run of j+1 on a loss — with all the
 * win branches collapsing into index 0. Done in place with a descending loop, because
 * ascending would overwrite `alive[j-1]` before it had been read and quietly compute a
 * different recurrence.
 *
 * The closed-form alternatives for this are either the same amount of code or wrong in
 * the tail. The common approximation 1 − (1 − q^k)^(n−k+1) double-counts overlapping
 * windows and overstates long streaks by a few percent — small, but this figure exists
 * to tell a frightened trader their streak was normal, and overstating it would reassure
 * them about the wrong thing.
 */
export function streakProbability(lossRate: number, trades: number, length: number): number {
  if (length <= 0) return 1;
  if (trades < length || lossRate <= 0) return 0;
  if (lossRate >= 1) return 1;

  const winRate = 1 - lossRate;
  // Length `length` rather than `length + 1`: reaching a run of `length` is the event
  // being measured, so that mass leaves the vector instead of being stored in it.
  const alive = new Float64Array(length);
  alive[0] = 1;

  for (let trial = 0; trial < trades; trial += 1) {
    let survived = 0;
    for (let j = 0; j < length; j += 1) survived += alive[j]!;

    for (let j = length - 1; j >= 1; j -= 1) alive[j] = alive[j - 1]! * lossRate;
    alive[0] = survived * winRate;
  }

  let survived = 0;
  for (let j = 0; j < length; j += 1) survived += alive[j]!;
  return Math.min(1, Math.max(0, 1 - survived));
}

/**
 * Expected number of distinct losing runs of at least `length` in `trades` trials.
 *
 * Exact, not an approximation. A maximal run of `length` or more begins at position i
 * exactly when trial i-1 was a win (or i is the first trial) and trials i…i+length-1
 * all lost, so summing those indicator expectations counts each qualifying run once:
 * q^k for the opening position, plus (n − k) further positions each needing a win in
 * front of them.
 *
 * This is reported alongside the probability because the two answer different
 * questions. "A 62% chance of at least one 5-loss run" and "expect 1.4 of them" are
 * both true, and the second is what tells a trader whether to plan for one bad
 * stretch or three.
 */
export function expectedStreakCount(lossRate: number, trades: number, length: number): number {
  if (length <= 0 || trades < length || lossRate <= 0) return 0;
  const opening = Math.pow(lossRate, length);
  return opening + (trades - length) * (1 - lossRate) * opening;
}

/**
 * The full distribution of the worst losing run, as P(worst >= k) for k = 1 upward.
 *
 * Returned as a cumulative ("survival") array because every figure the page needs is
 * a cheap transform of it: the point masses are successive differences, the mean is
 * the sum by the identity E[max] = Σ P(max >= k), and the median is the first index
 * where it drops below one half.
 *
 * Truncated once the remaining mass is negligible so a 2,000-trade sample does not
 * produce a 2,000-row table of zeroes.
 */
function survivalCurve(lossRate: number, trades: number): number[] {
  const curve: number[] = [];
  const limit = Math.min(trades, MAX_TRACKED_STREAK);
  for (let length = 1; length <= limit; length += 1) {
    const probability = streakProbability(lossRate, trades, length);
    curve.push(probability);
    if (probability < NEGLIGIBLE) break;
  }
  return curve;
}

/** Longest run of consecutive losing trades, in the order they were taken. */
export function longestLosingRun(rs: number[]): number {
  let longest = 0;
  let run = 0;
  for (const r of rs) {
    // A breakeven trade (exactly 0R) ends a losing run without being part of one. It
    // is a scratch, not a loss, and counting it either way would misstate the streak:
    // as a loss it invents a longer run than happened, as nothing it would weld two
    // separate runs into one.
    run = r < 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const pct = (value: number) => round(value * 100, 1);

/**
 * How ordinary the strategy's worst losing run was.
 *
 * @param rs realised R-multiples in the order the trades were taken. Order matters:
 *   `observedWorstStreak` is read off the actual sequence, while everything compared
 *   against it is derived from the loss rate alone, so shuffling the input would change
 *   one side of the comparison and not the other.
 * @returns undefined for an empty sample. There is no honest streak analysis of zero
 *   trades, and callers show an empty state rather than a table of zeroes.
 */
export function buildStreakAnalysis(rs: number[]): StreakAnalysis | undefined {
  if (!rs.length) return undefined;

  const trades = rs.length;
  const losses = rs.filter((r) => r < 0).length;
  const wins = rs.filter((r) => r > 0).length;
  const breakevenTrades = trades - losses - wins;
  const lossRate = losses / trades;
  const observedWorstStreak = longestLosingRun(rs);

  const survival = survivalCurve(lossRate, trades);
  const worstStreakDistribution = survival
    .map((atLeast, index) => ({
      length: index + 1,
      // P(worst === k) = P(worst >= k) − P(worst >= k+1). The final entry has nothing
      // after it, and its own probability is already below NEGLIGIBLE, so treating the
      // missing successor as 0 cannot distort a visible row.
      probabilityPct: pct(atLeast - (survival[index + 1] ?? 0)),
    }))
    .filter((row) => row.probabilityPct > 0);

  // E[max] = Σ P(max >= k) over k = 1.. — the layer-cake identity, which avoids having
  // to weight the point masses and so cannot drift from the survival curve above it.
  const expectedWorstStreak = survival.reduce((total, atLeast) => total + atLeast, 0);
  // The first length the worst run fails to exceed half the time. Reported next to the
  // mean because the distribution is skewed right: the mean is dragged up by rare very
  // long runs, and the median is the one a trader should plan around.
  const medianIndex = survival.findIndex((atLeast) => atLeast < 0.5);
  const medianWorstStreak = medianIndex === -1 ? survival.length : medianIndex;

  const observedStreakProbability =
    observedWorstStreak <= 0 ? 1 : (survival[observedWorstStreak - 1] ?? 0);

  // Always at least up to 8, and always three past whatever actually happened, so the
  // observed run is never the last row — a trader whose worst streak is the bottom of
  // the table cannot see what comes next, which is the question they are about to ask.
  const ladderMax = Math.min(trades, Math.max(8, observedWorstStreak + 3));
  const ladder: StreakLadderRow[] = [];
  for (let length = 2; length <= ladderMax; length += 1) {
    ladder.push({
      length,
      atLeastOncePct: pct(streakProbability(lossRate, trades, length)),
      expectedRuns: round(expectedStreakCount(lossRate, trades, length)),
    });
  }

  return {
    trades,
    winRatePct: pct(wins / trades),
    lossRate: round(lossRate, 4),
    breakevenTrades,
    observedWorstStreak,
    expectedWorstStreak: round(expectedWorstStreak, 1),
    medianWorstStreak,
    observedStreakProbabilityPct: pct(observedStreakProbability),
    worstStreakDistribution,
    ladder,
    verdict: verdictFor({
      trades,
      losses,
      lossRate,
      observedWorstStreak,
      expectedWorstStreak,
      medianWorstStreak,
      observedStreakProbability,
    }),
  };
}

/**
 * The one sentence a trader reads instead of the table.
 *
 * It is arithmetic, not a model, and it is written to be actionable in both directions:
 * a common streak gets called common, and a genuinely improbable one names the two
 * explanations rather than only the flattering one. Saying "you were unlucky" when the
 * likelier reading is "the win rate is not what the sample said" would be the more
 * comforting output and the more expensive one.
 */
function verdictFor(input: {
  trades: number;
  losses: number;
  lossRate: number;
  observedWorstStreak: number;
  expectedWorstStreak: number;
  medianWorstStreak: number;
  observedStreakProbability: number;
}): string {
  const {
    trades,
    losses,
    lossRate,
    observedWorstStreak,
    expectedWorstStreak,
    medianWorstStreak,
    observedStreakProbability,
  } = input;

  const sample = `${trades} ${trades === 1 ? "trade" : "trades"}`;
  const rate = `${(lossRate * 100).toFixed(1)}% loss rate`;

  if (losses === 0) {
    return (
      `No trade in this sample of ${sample} closed below breakeven, so there is no losing streak to ` +
      `assess and no loss rate to project one from. That is a property of the sample, not evidence ` +
      `that a losing run cannot happen — the first loss gives this section something to work with.`
    );
  }

  if (observedWorstStreak <= 1) {
    return (
      `The longest losing run in this sample is ${observedWorstStreak === 1 ? "a single trade" : "nothing"}. ` +
      `At a ${rate} over ${sample}, a run of ${medianWorstStreak} would be the more typical worst case, so ` +
      `this sample has been kinder on sequencing than the loss rate implies. Expect longer runs than you ` +
      `have seen, not because anything is wrong, but because ${sample} is not many chances for one to appear.`
    );
  }

  const chance = observedStreakProbability * 100;
  const streak = `${observedWorstStreak}-loss run`;
  const context =
    `Over ${sample} at a ${rate}, the worst run works out at ${expectedWorstStreak.toFixed(1)} on average ` +
    `and reaches ${medianWorstStreak} or more about half the time.`;

  if (chance >= 40) {
    return (
      `The ${streak} in this sample is ordinary. There is a ${chance.toFixed(0)}% chance of a run that long ` +
      `or longer arising purely by chance from a strategy with this win rate. ${context} Nothing about that ` +
      `streak is evidence the edge has stopped working.`
    );
  }

  if (chance >= 10) {
    return (
      `The ${streak} sits on the unlucky side of normal: a ${chance.toFixed(0)}% chance of happening by ` +
      `chance at this win rate. ${context} Uncomfortable, but well inside the range this loss rate produces ` +
      `on its own — it is not on its own a reason to change the strategy.`
    );
  }

  if (chance >= 1) {
    return (
      `The ${streak} is unusual: about a ${chance.toFixed(1)}% chance of arising by chance from a strategy ` +
      `with this win rate. ${context} One improbable run in a small sample is still the likeliest ` +
      `explanation, but this is the point at which it is worth checking whether the losses clustered in one ` +
      `market condition rather than being spread through the sample.`
    );
  }

  return (
    `The ${streak} is very unlikely under the loss rate this sample shows — roughly a ` +
    `${chance < 0.1 ? "under 0.1" : chance.toFixed(1)}% chance of it arising by chance. ${context} There are ` +
    `two readings and this calculation cannot separate them: a genuinely rare stretch, or a true loss ` +
    `rate higher than ${(lossRate * 100).toFixed(1)}% because the losses are not independent of each ` +
    `other. The block-bootstrap figures above assume the second and are the safer basis for sizing.`
  );
}
