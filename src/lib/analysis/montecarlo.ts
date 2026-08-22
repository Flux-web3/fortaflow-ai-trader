import type {
  Backtest,
  MonteCarloBand,
  MonteCarloBucket,
  MonteCarloMethod,
  MonteCarloPercentiles,
  MonteCarloReliability,
  MonteCarloResult,
  MonteCarloRuinLevel,
  MonteCarloSimulation,
} from "@/lib/types";

/**
 * Monte Carlo resampling of a backtest's own realised R-multiples.
 *
 * A backtest produces one sequence of trades and therefore one equity curve, and that
 * curve is a single sample from the distribution the strategy could have produced. It is
 * the sample a trader anchors on, which is the problem: reordering the same trades moves
 * the maximum drawdown by a factor of two or more, and a 40% net return with a 6%
 * drawdown can be the lucky corner of a distribution whose median is 12%. Resampling the
 * trades many times shows the shape of that distribution instead of one draw from it.
 *
 * WHY THE PRNG IS SEEDED
 * The seed is derived from the backtest id, so a given run always yields the same
 * figures. A risk statistic that changes on refresh is a statistic nobody can act on: a
 * trader who reads "18% chance of finishing down", reloads, and sees 21% has learned that
 * neither number means anything. Nothing here may call Math.random().
 *
 * WHY BOTH BOOTSTRAP VARIANTS ARE RUN
 * The independent bootstrap assumes one trade's outcome carries no information about the
 * next. In trading that is usually false — a strategy that suits one market condition
 * loses repeatedly while that condition is absent — and the consequence is specific
 * rather than vague: breaking the sequence up destroys the clustering that produces deep
 * drawdowns, so the iid variant systematically understates drawdown and ruin. The moving
 * block bootstrap keeps runs of consecutive trades intact and is the less flattering of
 * the two, which is why the page defaults to it.
 *
 * WHY SIZING MATCHES THE ENGINE
 * Position size compounds off current equity, exactly as lib/backtest/engine.ts does
 * (`units = equity * riskPerTradePct / 100 / stopDist`). If this simulated fixed risk
 * against the starting balance while the run it is compared against compounded, the
 * observed percentile would be measuring the difference between two sizing models rather
 * than between one draw and its distribution.
 */

/* ------------------------------------------------------------------ */
/* Seeded randomness                                                    */
/* ------------------------------------------------------------------ */

/**
 * FNV-1a, folded to an unsigned 32-bit integer — a stable seed from a backtest id.
 *
 * Deliberately not a hash of anything that changes: not the run timestamp, not the
 * trade values, not Date.now(). Editing the underlying trades legitimately changes the
 * output because the input R-multiples changed; nothing else may.
 */
export function seedFromId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * mulberry32 — a 32-bit generator with a period of 2^32 and no visible structure at the
 * scale used here.
 *
 * Chosen over a linear congruential generator because the low bits of an LCG are close
 * to periodic, and `Math.floor(random() * n)` for small n reads exactly those bits. That
 * would bias which trades get drawn, and a biased resample of 87 trades is not a
 * resample of 87 trades.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ------------------------------------------------------------------ */
/* Configuration                                                        */
/* ------------------------------------------------------------------ */

/**
 * Paths per method. Ten thousand is the point where the 5th and 95th percentiles stop
 * moving in the second decimal place between adjacent seeds; below about two thousand
 * they visibly wobble, and above twenty thousand nothing changes except the time the
 * page takes to render.
 */
const PATHS = 10_000;

/** Checkpoints on the fan chart. More than this is finer than a chart pixel. */
const BAND_CHECKPOINTS = 40;

/** Buckets each histogram aims for before the edges are snapped to round numbers. */
const HISTOGRAM_BUCKETS = 12;

/** The headline ruin level: losing half the account. */
const DEFAULT_RUIN_THRESHOLD_PCT = 50;

/** The whole ladder, so a trader sees the shape of the tail and not one point on it. */
const RUIN_LEVELS = [10, 20, 30, 40, 50, 75];

/* ------------------------------------------------------------------ */
/* Small numeric helpers                                                */
/* ------------------------------------------------------------------ */

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/** Linear-interpolated quantile of an already-ascending typed array. */
function quantile(ascending: Float64Array, q: number): number {
  if (!ascending.length) return 0;
  const position = (ascending.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return ascending[low]!;
  return ascending[low]! + (ascending[high]! - ascending[low]!) * (position - low);
}

function percentilesOf(ascending: Float64Array, digits: number): MonteCarloPercentiles {
  return {
    p5: round(quantile(ascending, 0.05), digits),
    p25: round(quantile(ascending, 0.25), digits),
    p50: round(quantile(ascending, 0.5), digits),
    p75: round(quantile(ascending, 0.75), digits),
    p95: round(quantile(ascending, 0.95), digits),
  };
}

/**
 * Share of values at or below `value`, as a percentage — where one observation sits in
 * a distribution.
 *
 * Binary search on the ascending array rather than a filter, because this is called on
 * 10,000-element arrays and a linear scan here was measurable next to the simulation
 * itself.
 *
 * Two decimals, not one. With 10,000 paths the resolution of this estimate is 0.01
 * percentage points, and the figures that matter most here are small: a risk of ruin of
 * 0.04% rounded to one decimal becomes 0.0%, which reads as "cannot happen".
 */
function percentileRank(ascending: Float64Array, value: number): number {
  let low = 0;
  let high = ascending.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ascending[mid]! <= value) low = mid + 1;
    else high = mid;
  }
  return round((low / ascending.length) * 100, 2);
}

/**
 * A round bucket width near `raw` — 1, 2, 2.5 or 5 times a power of ten.
 *
 * Histogram edges land on numbers a human recognises, so an axis reads "−10, −5, 0, 5"
 * rather than "−9.37, −4.21, 0.95". Snapping the width also puts an edge exactly on zero,
 * which matters because the chart colours a bucket by the sign of its lower edge: an
 * unsnapped bucket straddling zero would be painted entirely green or entirely red and
 * would misreport which share of outcomes lost money.
 */
function niceWidth(raw: number): number {
  if (!(raw > 0)) return 1;
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const normalised = raw / magnitude;
  const step =
    normalised <= 1 ? 1 : normalised <= 2 ? 2 : normalised <= 2.5 ? 2.5 : normalised <= 5 ? 5 : 10;
  return step * magnitude;
}

/** Drops the decimal point from bucket labels that do not need one. */
const edgeLabel = (value: number) => `${Number(value.toFixed(2))}%`;

/**
 * Histogram over percentage values, with edges at multiples of a round width.
 *
 * Because every edge is a multiple of the width, zero is always an edge whenever the
 * data straddles it — see niceWidth. Empty interior buckets are kept: a gap in the
 * middle of a distribution is information, and dropping it would draw two separate
 * humps as though they were adjacent.
 */
function histogram(ascending: Float64Array, floorAtZero: boolean): MonteCarloBucket[] {
  if (!ascending.length) return [];
  const lowest = floorAtZero ? 0 : ascending[0]!;
  const highest = ascending[ascending.length - 1]!;
  const span = highest - lowest;
  const width = niceWidth((span || Math.abs(highest) || 1) / HISTOGRAM_BUCKETS);

  const firstIndex = Math.floor(lowest / width);
  const lastIndex = Math.floor(highest / width);
  const counts = new Int32Array(lastIndex - firstIndex + 1);

  for (let i = 0; i < ascending.length; i += 1) {
    const bucket = Math.min(lastIndex, Math.max(firstIndex, Math.floor(ascending[i]! / width)));
    counts[bucket - firstIndex] = counts[bucket - firstIndex]! + 1;
  }

  return Array.from(counts, (paths, offset) => {
    const from = round((firstIndex + offset) * width, 2);
    return {
      // The lower edge alone, because twelve "−5 to 0%" labels do not fit on a chart
      // axis. `from` and `to` travel with the bucket for the tooltip to spell out.
      label: edgeLabel(from),
      from,
      to: round(from + width, 2),
      paths,
      sharePct: round((paths / ascending.length) * 100, 2),
    };
  });
}

/* ------------------------------------------------------------------ */
/* The simulation                                                       */
/* ------------------------------------------------------------------ */

/**
 * Trades per drawn block, by the n^(1/3) rule of thumb for the moving block bootstrap.
 *
 * Clamped at both ends for reasons that are not symmetric. Below 2 the block bootstrap
 * degenerates into the independent one and the page would show two identical columns
 * under different names. Above 20 each path is a handful of long slabs of the original
 * sequence, so the paths stop being independent of each other and the percentiles
 * narrow — a spurious confidence, which is the exact failure this page exists to prevent.
 */
export function blockLengthFor(sampleSize: number): number {
  return Math.min(20, Math.max(2, Math.round(Math.cbrt(sampleSize))));
}

interface PathOutcomes {
  finalEquity: Float64Array;
  returnPct: Float64Array;
  /** Positive magnitudes, matching BacktestMetrics.maxDrawdownPct. */
  maxDrawdownPct: Float64Array;
  /** Lowest equity each path ever reached — what the ruin ladder is read from. */
  troughEquity: Float64Array;
  /** Equity at each checkpoint, checkpoint-major so a checkpoint's slice is contiguous. */
  snapshots: Float64Array;
  checkpoints: number[];
}

/**
 * Runs `PATHS` resampled equity curves and keeps only the per-path summaries.
 *
 * The full curves are never retained. Ten thousand paths of a few hundred trades is
 * millions of numbers, and the only per-step figure the page shows is a percentile band,
 * which needs equity at forty checkpoints rather than at every trade.
 *
 * @param blockLength 1 for the independent bootstrap; anything higher draws contiguous
 *   runs, wrapping at the end of the sample. Wrapping (a circular block bootstrap)
 *   rather than rejecting late start positions, because rejection would make the last
 *   `blockLength - 1` trades of the sample appear in fewer paths than the rest — an
 *   arbitrary under-weighting of whatever happened to be at the end of the backtest.
 */
function simulatePaths(
  rs: number[],
  startingEquity: number,
  riskFraction: number,
  tradesPerPath: number,
  blockLength: number,
  random: () => number,
): PathOutcomes {
  const sampleSize = rs.length;
  const source = Float64Array.from(rs);

  const step = Math.max(1, Math.ceil(tradesPerPath / BAND_CHECKPOINTS));
  const checkpoints = [0];
  for (let trade = step; trade < tradesPerPath; trade += step) checkpoints.push(trade);
  if (checkpoints[checkpoints.length - 1] !== tradesPerPath) checkpoints.push(tradesPerPath);

  const finalEquity = new Float64Array(PATHS);
  const returnPct = new Float64Array(PATHS);
  const maxDrawdownPct = new Float64Array(PATHS);
  const troughEquity = new Float64Array(PATHS);
  const snapshots = new Float64Array(checkpoints.length * PATHS);

  for (let path = 0; path < PATHS; path += 1) {
    let equity = startingEquity;
    let peak = startingEquity;
    let trough = startingEquity;
    let worstDrawdown = 0;

    let cursor = 0;
    let blockRemaining = 0;
    let nextCheckpoint = 0;

    if (checkpoints[0] === 0) {
      snapshots[path] = equity;
      nextCheckpoint = 1;
    }

    for (let trade = 0; trade < tradesPerPath; trade += 1) {
      if (blockRemaining === 0) {
        cursor = Math.floor(random() * sampleSize);
        blockRemaining = blockLength;
      }
      const r = source[cursor]!;
      cursor = cursor + 1 === sampleSize ? 0 : cursor + 1;
      blockRemaining -= 1;

      equity += equity * riskFraction * r;
      // An account cannot owe the broker in this model, and a ruined one stops trading.
      // Without the floor a single catastrophic R at high risk would drive equity
      // negative and every subsequent compounding step would then move it the wrong way,
      // producing paths that "recover" from below zero.
      if (equity < 0) equity = 0;

      if (equity > peak) peak = equity;
      if (equity < trough) trough = equity;
      if (peak > 0) {
        const drawdown = ((peak - equity) / peak) * 100;
        if (drawdown > worstDrawdown) worstDrawdown = drawdown;
      }

      if (nextCheckpoint < checkpoints.length && trade + 1 === checkpoints[nextCheckpoint]) {
        snapshots[nextCheckpoint * PATHS + path] = equity;
        nextCheckpoint += 1;
      }
    }

    finalEquity[path] = equity;
    returnPct[path] = startingEquity > 0 ? ((equity - startingEquity) / startingEquity) * 100 : 0;
    maxDrawdownPct[path] = worstDrawdown;
    troughEquity[path] = trough;
  }

  return { finalEquity, returnPct, maxDrawdownPct, troughEquity, snapshots, checkpoints };
}

function summariseMethod(
  method: MonteCarloMethod,
  outcomes: PathOutcomes,
  startingEquity: number,
  tradesPerPath: number,
  blockLength: number,
  ruinThresholdPct: number,
  observed: { netReturnPct: number; maxDrawdownPct: number },
): MonteCarloResult {
  const finalEquity = outcomes.finalEquity.slice().sort();
  const returnPct = outcomes.returnPct.slice().sort();
  const drawdownPct = outcomes.maxDrawdownPct.slice().sort();
  const troughs = outcomes.troughEquity.slice().sort();

  const bands: MonteCarloBand[] = outcomes.checkpoints.map((trade, index) => {
    const slice = outcomes.snapshots.slice(index * PATHS, (index + 1) * PATHS).sort();
    return { trade, ...percentilesOf(slice, 2) };
  });

  // Ruin is read off each path's LOWEST equity, not its last. A path that halved and
  // then recovered still halved, and a trader who would have stopped trading at that
  // point never saw the recovery — counting only the closing balance would report a
  // risk of ruin close to zero for strategies that routinely visit it.
  const shareBelow = (level: number) => percentileRank(troughs, startingEquity * (1 - level / 100));

  const ruinLadder: MonteCarloRuinLevel[] = RUIN_LEVELS.map((lossPct) => ({
    lossPct,
    probabilityPct: shareBelow(lossPct),
  }));

  return {
    method,
    paths: PATHS,
    tradesPerPath,
    blockLength,
    finalEquity: percentilesOf(finalEquity, 2),
    finalReturnPct: percentilesOf(returnPct, 1),
    maxDrawdownPct: percentilesOf(drawdownPct, 1),
    bands,
    returnHistogram: histogram(returnPct, false),
    drawdownHistogram: histogram(drawdownPct, true),
    probabilityOfLossPct: round(percentileRank(returnPct, 0), 1),
    probabilityOfRuinPct: shareBelow(ruinThresholdPct),
    ruinLadder,
    observedReturnPercentile: percentileRank(returnPct, observed.netReturnPct),
    observedDrawdownPercentile: percentileRank(drawdownPct, observed.maxDrawdownPct),
  };
}

/* ------------------------------------------------------------------ */
/* Reliability, and the sentences                                       */
/* ------------------------------------------------------------------ */

/**
 * How much weight the figures deserve, decided solely by how many trades were resampled.
 *
 * This exists because the arithmetic cannot express its own weakness. A bootstrap over
 * eight trades draws from eight numbers forever: no percentile it prints describes an
 * outcome those eight trades could not already produce, the tails are entirely the tails
 * of one small sample, and it renders to the same decimal places as a bootstrap over
 * eight hundred. The page shows this beside the headline rather than in a tooltip,
 * because a trader who does not scroll must still see it.
 */
export function reliabilityFor(sampleTrades: number): MonteCarloReliability {
  const resamples = `${sampleTrades} ${sampleTrades === 1 ? "trade" : "trades"}`;

  if (sampleTrades < 20) {
    return {
      level: "insufficient",
      headline: `Too few trades to simulate — every figure below resamples just ${resamples}`,
      detail:
        `A bootstrap cannot invent outcomes the sample does not contain. With ${resamples} to draw ` +
        `from, the 5th and 95th percentiles are decided by one or two individual trades, and a single ` +
        `unusually large winner or loser will be present in most of the 10,000 paths. Read these ` +
        `numbers as a description of this small sample and nothing more — not as a forecast, and not ` +
        `as a basis for position sizing. Backtest a longer period, or a second instrument, before ` +
        `acting on anything here.`,
    };
  }

  if (sampleTrades < 50) {
    return {
      level: "indicative",
      headline: `Indicative only — ${resamples} in the sample`,
      detail:
        `${resamples} is enough for the centre of the distribution to mean something and not enough ` +
        `for the tails. Treat the median outcome and the 25th–75th band as rough, and the 5th and ` +
        `95th percentiles and the risk of ruin as the roughest figures on the page — they rest on the ` +
        `handful of largest trades in the sample. Around 100 trades is where the tails start to settle.`,
    };
  }

  if (sampleTrades < 150) {
    return {
      level: "usable",
      headline: `Usable — ${resamples} resampled`,
      detail:
        `${resamples} supports the percentile bands and the drawdown distribution reasonably well. ` +
        `The extreme tails still move with the sample's few largest trades, so treat the risk of ruin ` +
        `as an order of magnitude rather than a precise figure. Everything here also assumes the ` +
        `future resembles the period tested; no amount of resampling can check that.`,
    };
  }

  return {
    level: "solid",
    headline: `Solid sample — ${resamples} resampled`,
    detail:
      `${resamples} is enough for the percentile bands, the drawdown distribution and the risk of ` +
      `ruin to be stable figures rather than artefacts of a short sample. The remaining limitation is ` +
      `not statistical: resampling reuses the market conditions of the period tested, so a regime ` +
      `this strategy has never traded through is absent from every one of the 10,000 paths.`,
  };
}

const signed = (value: number, digits = 1) =>
  `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(digits)}%`;

/**
 * What the two bootstrap variants disagree about.
 *
 * The gap between them is the measurable cost of sequence dependence in this specific
 * sample, which is the one thing a trader can do something about — it is the difference
 * between sizing for the drawdown they saw and sizing for the drawdown the same trades
 * produce in a less kind order.
 */
function sequenceNoteFor(iid: MonteCarloResult, block: MonteCarloResult): string {
  const drawdownGap = block.maxDrawdownPct.p50 - iid.maxDrawdownPct.p50;
  const lossGap = block.probabilityOfLossPct - iid.probabilityOfLossPct;
  const blocks = `blocks of ${block.blockLength}`;

  if (Math.abs(drawdownGap) < 0.5 && Math.abs(lossGap) < 1.5) {
    return (
      `Drawing trades in ${blocks} rather than independently barely changes the result — median ` +
      `drawdown ${block.maxDrawdownPct.p50.toFixed(1)}% against ${iid.maxDrawdownPct.p50.toFixed(1)}%. ` +
      `Wins and losses in this sample are not noticeably clustered, so the ordering of the trades is ` +
      `carrying little of the risk.`
    );
  }

  if (drawdownGap > 0) {
    return (
      `Keeping trades in ${blocks} deepens the median drawdown from ${iid.maxDrawdownPct.p50.toFixed(1)}% ` +
      `to ${block.maxDrawdownPct.p50.toFixed(1)}% and moves the chance of finishing down from ` +
      `${iid.probabilityOfLossPct.toFixed(1)}% to ${block.probabilityOfLossPct.toFixed(1)}%. That gap is ` +
      `clustering: wins and losses in this sample arrive in runs, and any figure that assumes they do ` +
      `not — including the losing-streak probabilities lower down this page — understates the risk by ` +
      `about that much.`
    );
  }

  return (
    `Keeping trades in ${blocks} produces a shallower median drawdown ` +
    `(${block.maxDrawdownPct.p50.toFixed(1)}% against ${iid.maxDrawdownPct.p50.toFixed(1)}%), which means ` +
    `wins and losses in this sample alternate more than chance would predict rather than clustering. ` +
    `The independent figures are then the more conservative of the two — read those when sizing.`
  );
}

function summaryFor(
  simulation: Omit<MonteCarloSimulation, "summary" | "sequenceNote" | "disclaimer">,
  result: MonteCarloResult,
): string {
  const { observed, sampleTrades, startingEquity, riskPerTradePct, ruinThresholdPct } = simulation;
  const median = result.finalReturnPct.p50;
  const luckier =
    result.observedReturnPercentile >= 50
      ? `better than ${result.observedReturnPercentile.toFixed(0)}% of them`
      : `worse than ${(100 - result.observedReturnPercentile).toFixed(0)}% of them`;

  return (
    `Resampling this run's ${sampleTrades} R-multiples into ${result.paths.toLocaleString("en-US")} ` +
    `alternative orderings, at the ${riskPerTradePct}% risk per trade the run was sized with and from ` +
    `the same starting balance, the median outcome is ${signed(median)} and the middle half of paths ` +
    `land between ${signed(result.finalReturnPct.p25)} and ${signed(result.finalReturnPct.p75)}. ` +
    `${result.probabilityOfLossPct.toFixed(1)}% of paths finished below the starting balance and ` +
    `${result.probabilityOfRuinPct.toFixed(2)}% touched a ${ruinThresholdPct}% loss at some point. ` +
    `Median worst drawdown is ${result.maxDrawdownPct.p50.toFixed(1)}% against the ` +
    `${observed.maxDrawdownPct.toFixed(1)}% this run actually suffered. The run that happened returned ` +
    `${signed(observed.netReturnPct)}, which is ${luckier} — the same trades in a different order, at ` +
    `the same ${riskPerTradePct}% risk on ${startingEquity.toLocaleString("en-US")}. None of this is a ` +
    `forecast: it is the range of outcomes these particular trades can produce, reordered.`
  );
}

/* ------------------------------------------------------------------ */
/* Entry point                                                          */
/* ------------------------------------------------------------------ */

/**
 * Both bootstrap variants over a completed backtest's realised R-multiples.
 *
 * @returns undefined when there is nothing to resample — no trades, or no starting
 *   balance and risk percentage to size them against. Callers render an empty state
 *   rather than a page of zeroes.
 */
export function runMonteCarlo(backtest: Backtest): MonteCarloSimulation | undefined {
  const rs = backtest.trades.map((trade) => trade.rMultiple);
  const startingEquity = backtest.initialCapital;
  const riskFraction = backtest.riskPerTradePct / 100;
  if (!rs.length || !(startingEquity > 0) || !(riskFraction > 0)) return undefined;

  const sampleTrades = rs.length;
  const seed = seedFromId(backtest.id);
  const blockLength = blockLengthFor(sampleTrades);
  const ruinThresholdPct = DEFAULT_RUIN_THRESHOLD_PCT;

  const wins = rs.filter((r) => r > 0).length;
  const observed = {
    finalEquity: round(
      backtest.equityCurve[backtest.equityCurve.length - 1]?.equity ?? startingEquity,
      2,
    ),
    netReturnPct: backtest.metrics.netReturnPct,
    maxDrawdownPct: backtest.metrics.maxDrawdownPct,
    expectancyR: round(rs.reduce((total, r) => total + r, 0) / sampleTrades, 3),
    winRatePct: round((wins / sampleTrades) * 100, 1),
  };

  // Two generators from one seed, so switching methods in the UI cannot change the other
  // method's figures and re-running one variant alone stays reproducible. The offset is
  // the golden-ratio constant used for this purpose in the splitmix family; any fixed
  // odd constant would do, but it must be fixed.
  const iidOutcomes = simulatePaths(
    rs,
    startingEquity,
    riskFraction,
    sampleTrades,
    1,
    mulberry32(seed),
  );
  const blockOutcomes = simulatePaths(
    rs,
    startingEquity,
    riskFraction,
    sampleTrades,
    blockLength,
    mulberry32((seed ^ 0x9e3779b9) >>> 0),
  );

  const iid = summariseMethod(
    "iid",
    iidOutcomes,
    startingEquity,
    sampleTrades,
    1,
    ruinThresholdPct,
    observed,
  );
  const block = summariseMethod(
    "block",
    blockOutcomes,
    startingEquity,
    sampleTrades,
    blockLength,
    ruinThresholdPct,
    observed,
  );

  const core = {
    backtestId: backtest.id,
    strategyName: backtest.strategyName,
    strategyVersion: backtest.strategyVersion,
    // The backtest's own timestamp, deliberately not Date.now(). Every other field here
    // is a pure function of the backtest, and a wall-clock field would break that for no
    // gain: it would make two identical simulations compare unequal, which is exactly the
    // property the seeding above exists to guarantee and the cheapest way to test it.
    runAt: backtest.runAt,
    seed,
    sampleTrades,
    startingEquity,
    riskPerTradePct: backtest.riskPerTradePct,
    ruinThresholdPct,
    observed,
    iid,
    block,
    reliability: reliabilityFor(sampleTrades),
  };

  return {
    ...core,
    // Summarised from the block variant because that is what the page opens on. Writing
    // the summary from the iid figures while the table showed the block ones would put
    // two different drawdowns on the same screen with no way to tell which was which.
    summary: summaryFor(core, block),
    sequenceNote: sequenceNoteFor(iid, block),
    disclaimer:
      "Resampling a historical simulation. It describes the range of outcomes this run's own " +
      "trades can produce in a different order — not a prediction, and not evidence that the " +
      "strategy will behave this way in conditions it has not traded through.",
  };
}
