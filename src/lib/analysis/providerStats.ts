/*
 * Performance metrics computed from a broker's own fills, and nothing else.
 *
 * PROVENANCE, WHICH IS THE POINT OF A SEPARATE MODULE
 * Every number here derives solely from `ProviderExecution` rows — the deals the connector
 * ingested from the trader's live account. No journal entry, no backtest trade and no
 * user-entered figure reaches this file, and the input type is the enforcement: a
 * `JournalEntry` does not structurally satisfy `ProviderExecution`, so a caller cannot mix
 * the two sources by accident. That separation is deliberate. A journal is what the trader
 * says they did and a deal history is what the broker says happened, and averaging the two
 * produces a figure that describes neither. Per-metric field provenance is listed against
 * each field on `ProviderExecutionStats` below.
 *
 * WHAT COUNTS AS A TRADE, WHICH IS THE EASIEST THING HERE TO GET WRONG
 * A MetaTrader deal is a fill, not a round turn. One trade normally produces two deals, and
 * MT5 books the entire round-trip profit onto the closing one while the opening deal's
 * profit is zero. So counting rows as trades roughly doubles the trade count, halves the
 * average trade, and — worse — files every opening fill as a break-even trade, because its
 * profit really is 0. A trader with ten winners would be shown twenty trades at a 50% win
 * rate. Every figure would be individually explicable and collectively a lie.
 *
 * Deals are therefore grouped by `positionExternalId`, and one closed position is one trade.
 * That key is MT5's `DEAL_POSITION_ID`, stamped on every deal belonging to a position, and
 * `supabase/functions/integrations/providers/metatrader/map/deals.ts:186-190` states its
 * purpose directly: "This is what makes a round turn reconstructible: MT5 stamps every deal
 * with the ticket of the position it belongs to, so the entry deal and every closing deal
 * share one value." Grouping also handles partial closes correctly for free — a position
 * closed in three tranches is one trade whose profit accumulates, not three trades.
 *
 * WHY `entry` IS NOT USED, HAVING BEEN CHECKED RATHER THAN ASSUMED
 * The obvious discriminator is the deal's `DEAL_ENTRY_IN`/`DEAL_ENTRY_OUT` flag, and it is
 * not available. `dealRow` in `supabase/functions/connector/ingest-rows.ts:222-279` is the
 * only writer of `provider_executions`, and it writes eighteen columns; `entry` is not one
 * of them. The value does reach the server — the Python connector emits it and
 * `metatrader/payloads.ts:295` types it — but it comes to rest inside the `raw` jsonb blob,
 * and `raw` is deliberately absent from every browser-facing projection for the reasons
 * given at `src/lib/types/providers.ts:20-29`. It is therefore unreachable from this
 * module's input type, and no amount of care here can recover it.
 *
 * `realisedPnl` is not a substitute for it. An opening fill reports 0 and a genuinely
 * break-even close also reports 0, so a per-row test on that field cannot tell an entry from
 * a scratch trade, and picking either reading silently discards or invents trades.
 *
 * THE COMPLETENESS TEST, AND WHY THE TRADE COUNT IS A FLOOR
 * Summing profit over a position's deals is only sound when all of that position's deals are
 * present. `map/positions.ts:140-148` makes the hazard explicit and refuses to reconstruct a
 * figure without a test for it: "A sum over some of them is understated, and an understated
 * realised figure looks exactly like a correct one. There is a completeness test that makes
 * this decidable rather than hopeful." The test it names is the presence of the position's
 * `DEAL_ENTRY_IN` deal — which, per the paragraph above, cannot be identified here.
 *
 * The test used instead is quantity flatness: buy volume and sell volume within a position
 * group must cancel. A position that opened and closed inside the ingested window nets to
 * zero, and that is provable from `side` and `quantity` alone. Both ways of being incomplete
 * fail it identically and safely — a position still open has no closing volume, and a
 * position whose opening deal predates the connector's first sync has no opening volume — so
 * neither is reported as a finished trade.
 *
 * The cost is undercounting, and it is stated rather than hidden. A round turn whose opening
 * deal is older than the trader's ingest history is not counted, so `totalTrades` is a lower
 * bound on the trades the account really closed. `unmatchedPositions` carries how many groups
 * were set aside, so a caller can show the coverage instead of implying there was none.
 * Undercounting a known amount is recoverable; reporting an unverifiable P&L as though it
 * were measured is not.
 *
 * KNOWN LIMITATION — NETTING AND REVERSALS
 * On a netting account a reversal reuses one position id across what a trader would call two
 * trades, and a `DEAL_ENTRY_INOUT` deal closes one and opens the next. Such a group only goes
 * flat at the end of the chain, so it is counted once, with the whole chain's profit. That
 * understates the trade count and overstates the average trade for anyone who reverses rather
 * than closes. Hedging accounts, where each position has its own id, are unaffected. This is
 * not fixable without `entry`.
 *
 * NET OF FEES, DELIBERATELY
 * Every P&L figure here is net: `realisedPnl + fee`, summed over the position's deals. MT5's
 * `DEAL_PROFIT` excludes commission and swap, and `ingest-rows.ts:254` writes `fee` as
 * `commission + swap + fee` with every sign left exactly as MetaTrader set it, so a cost is a
 * negative number and addition is the correct operation. `src/lib/types/providers.ts:224-228`
 * fixes that convention. `pnlBeforeFees` and `totalFees` are also returned so that
 * `netPnl === pnlBeforeFees + totalFees` and a trader reconciling against a broker statement
 * can see which figure they are looking at rather than guessing.
 *
 * One component of that sum is not fully trusted upstream, and it would be dishonest to
 * present the net as exact without saying so. `map/deals.ts:227-232` records that the sign of
 * MT5's `DEAL_FEE` has never been read out of a live terminal — "Both conventions exist in
 * MT5's own structures" — and the unwired mapper at `map/deals.ts:250` subtracts it as a
 * magnitude where the live ingest path adds it signed. The two disagree. For the great
 * majority of brokers `DEAL_FEE` is zero and the disagreement is invisible; where it is not
 * zero, every net figure here inherits that uncertainty, bounded by twice the broker fee.
 * Commission and swap, which dominate real costs, are not in doubt.
 *
 * ON NULL, INFINITY AND NaN
 * The rule is not uniform across the fields, because the formatters are not uniform either.
 * Measured against `src/lib/format.ts`, non-finite input behaves like this:
 *
 *   ratio(NaN)   -> "—"       percent(NaN)   -> "NaN%"        currency(NaN)   -> "$NaN"
 *   ratio(+Inf)  -> "∞"       percent(+Inf)  -> "Infinity%"   currency(+Inf)  -> "$∞"
 *   ratio(-Inf)  -> "—"                                       currency(-Inf)  -> "-$∞"
 *
 * `ratio` guards with `Number.isFinite` at `format.ts:67` and is the only one of the three
 * that does. `percent` (`:51-56`) and `currency` (`:17-41`) hand the value straight to
 * `toFixed`/`Intl`, which is how the literal strings "NaN%" and "$NaN" reach a screen. So the
 * safe representation depends entirely on which formatter a field is destined for.
 *
 * Every rate and average here is therefore `number | null`, and null means the quantity is
 * undefined rather than zero. These are the `percent`/`currency` fields, and null is the only
 * value that cannot be formatted into a lie: `percent(null)` does not compile, so the em dash
 * is enforced by the type checker rather than by a caller remembering to gate. It also follows
 * the convention of the data being read — `src/lib/types/providers.ts:13-18`, where null is
 * "not reported" and is a different fact from zero.
 *
 * `profitFactor` is the deliberate exception: a bare `number` that may be non-finite. It is
 * dimensionless and renders through `ratio()`, the one formatter that guards, so there is
 * nothing to protect it from. Three reasons it keeps the sentinels rather than joining the
 * nullable rule above.
 *
 * FIRST, IT IS THE SETTLED CONVENTION OF THIS REPOSITORY, not a fresh choice. `statsFromR`
 * (`./index.ts:115-120`) and `buildDashboard` (`:1161-1166`) both return `POSITIVE_INFINITY`
 * when gross loss is zero and `NaN` when there is nothing to divide, and
 * `routes/dashboard.tsx:135-149` records the reasoning verbatim. A second answer to the same
 * question is how a codebase ends up printing `∞` for an account on one page and `—` for the
 * same account on another.
 *
 * SECOND, THE FIELD ITSELF CARRIES TWO DISTINCT FACTS AND NULL CARRIES ONE. `POSITIVE_INFINITY`
 * means gross loss is zero while gross profit is not — the factor is genuinely unbounded, and
 * `ratio()` prints `∞`. `NaN` means there was nothing to divide: no measured trades, or nothing
 * but scratches, and `ratio()` prints an em dash. Those are opposite claims — one says every
 * measured trade won, the other says nothing is known — and collapsing them into a single null
 * pushes the distinction onto counts that a caller has to remember to consult. Keeping it on the
 * value means the default rendering, `ratio(stats.profitFactor)`, is already correct.
 *
 * THIRD, THE SENTINEL LICENCE AT `index.ts:1150-1156` IS HONOURED RATHER THAN ASSUMED. Nothing
 * persists a `ProviderExecutionStats`: it is computed on read from rows the browser already
 * holds, so there is no `JSON.stringify` boundary between here and the screen to turn `Infinity`
 * into null, and no consumer does arithmetic on the field — it is formatted and toned, nothing
 * else. If either ever stops being true, clamp at that new boundary the way
 * `src/lib/backtest/metrics.ts` clamps the persisted `BacktestMetrics.profitFactor` to
 * `MAX_RATIO`; do not change the meaning of the value here.
 *
 * THE TWO SENTINELS MUST NOT BE COLLAPSED BY CALLERS EITHER, because `profitFactorTone`
 * (`src/components/ui/metric-card.tsx:62-66`) reads any non-finite factor as "no losing trades
 * yet" — right for the unbounded case and a lie for an empty account, where it claims an
 * unbroken run of winners. `routes/dashboard.tsx:150-158` gates on `hasTrades` ahead of the
 * helper for exactly that reason, and a caller here should gate on `totalTrades === 0` the
 * same way before passing the value in.
 *
 * `toneFor` (`format.ts:203`) is the WRONG helper for a profit factor and using it is a bug
 * rather than a shortcut: it splits on zero, and profit factor breaks even at 1.0, so every
 * losing system from 0.01 to 0.99 comes out green. `profitFactorTone` encodes the 1.0 pivot
 * and is the right one. `toneFor` and `signTone` remain correct for the signed money fields
 * here, which do break even at zero.
 *
 * Counts and sums are plain numbers and are 0 on an empty input, because a sum over no trades
 * is genuinely zero rather than unknown. `totalTrades === 0` is the discriminator a caller
 * should branch on to choose an empty state, in the same spirit as `hasAccount` at
 * `src/lib/types/providers.ts:263-267`.
 */

import type { ProviderExecution } from "../types/providers";

/**
 * How far a position group's signed volume may drift from zero and still count as flat.
 *
 * The comparison is against a sum of floating-point lot sizes, so an exact `=== 0` test would
 * reject a genuinely closed position over a 1e-17 residue and quietly drop the trade. This
 * sits far below the smallest volume any broker deals in — a micro lot is 0.001 — and far
 * above the residue from summing a few dozen such numbers, so it cannot mistake a real
 * open remainder for rounding noise in either direction.
 */
const FLAT_EPSILON = 1e-9;

const MS_PER_DAY = 86_400_000;

/** Local to this module, as in `./probability.ts:140` and `./index.ts:59`. */
const round = (value: number, digits = 2) => Number(value.toFixed(digits));

/**
 * One position that opened and closed inside the ingested deals.
 *
 * Exported because the grouping rule is the substance of this module rather than an
 * implementation detail, and a rule that decides what counts as a trade should be assertable
 * on its own instead of only through the aggregates computed from it.
 */
export interface ProviderRoundTrip {
  /** The `DEAL_POSITION_ID` every deal in this round turn shares. */
  positionExternalId: string;
  /** Taken from the first deal in the group; MT5 does not let a position change instrument. */
  symbol: string;
  /** How many fills made up this round turn. Two is typical; more means a partial close. */
  fills: number;
  /**
   * Summed `realisedPnl` across the group, before costs, or null when no deal in the group
   * reported one at all. Null is not zero: see `pnl` below.
   */
  pnlBeforeFees: number | null;
  /** Summed `fee`, signed as MetaTrader signs it, so a cost is negative. */
  fees: number;
  /**
   * The round turn's result net of costs, or null when the provider reported no profit for
   * any deal in it. A null here is "the broker did not tell us", which is a different fact
   * from a scratch trade, and it is kept distinct all the way to `tradesWithUnknownPnl`
   * rather than being flattened to 0 — flattening it would file an unmeasured trade as
   * break-even and drag the win rate down for a data-availability reason.
   */
  pnl: number | null;
  /** Earliest and latest parseable `executedAt` in the group. */
  openedAt: string;
  closedAt: string;
}

/**
 * Every figure this module computes, with the fields each one reads.
 *
 * Read the module header before changing any of these — several of them are null-valued for
 * reasons that are argued there rather than obvious here.
 */
export interface ProviderExecutionStats {
  /* ---- coverage: how much of the input reached the metrics ---- */

  /** Rows handed in. Reads: nothing but the array length. */
  executionsRead: number;
  /**
   * Deals with no `positionExternalId`, which cannot be grouped into a round turn and are
   * excluded from every figure below. On MT5 a blank position id means a deal belonging to no
   * position — a deposit or a commission sweep — and `map/deals.ts:195-197` warns that
   * substituting an order id there "would invent a pairing key". Ingest already drops
   * non-fills, because `side()` returns null for them
   * (`supabase/functions/connector/ingest-map.ts:170-175`), so this should be 0 in practice;
   * it is counted rather than assumed, because a metric that silently ignores rows is
   * indistinguishable from one that has no rows to ignore. Reads: `positionExternalId`.
   */
  ungroupedExecutions: number;
  /**
   * Position groups whose volume did not cancel, so completeness could not be established.
   * Conflates two cases on purpose, because nothing available here separates them: a position
   * still open, and a position whose opening deal predates the ingested history. Reads:
   * `positionExternalId`, `side`, `quantity`.
   */
  unmatchedPositions: number;

  /* ---- counts: winning + losing + breakEven + unknown === totalTrades ---- */

  /** Closed round turns identified. A lower bound; see the header. */
  totalTrades: number;
  /** Trades whose net P&L is strictly above zero. Reads: `realisedPnl`, `fee`. */
  winningTrades: number;
  /** Strictly below zero. Reads: `realisedPnl`, `fee`. */
  losingTrades: number;
  /**
   * Exactly zero, which is neither a win nor a loss. Follows the repo's settled convention —
   * `toneFor` at `src/lib/format.ts:203-204` paints a flat zero neutral, and
   * `probability.ts:130-133` calls a scratch "not a loss, and counting it either way would
   * misstate the streak". Reads: `realisedPnl`, `fee`.
   */
  breakEvenTrades: number;
  /**
   * Closed round turns where no deal reported a `realisedPnl`, so the outcome is unmeasured.
   * Excluded from every money figure and from the win-rate denominator. Reads: `realisedPnl`.
   */
  tradesWithUnknownPnl: number;

  /* ---- rates ---- */

  /**
   * Winners as a percentage of trades with a known outcome, to one decimal, matching the
   * 0–100 scale used at `./index.ts:1032` and `src/lib/backtest/metrics.ts:314`. Break-even
   * trades are in the denominator — a scratch is a known outcome that is not a win — and
   * unknown-P&L trades are not, since including them would report a worse win rate for a
   * gap in the data than for a losing streak. Null when no trade has a known outcome, where
   * the repo's older `0/0` guards return 0; see the header on why null is used here.
   */
  winRate: number | null;

  /* ---- money: all net of fees, all signed ---- */

  /** Sum of winning trades' net P&L. Positive. Reads: `realisedPnl`, `fee`. */
  grossProfit: number;
  /**
   * Sum of losing trades' net P&L, kept NEGATIVE rather than as a magnitude.
   *
   * The repo is split — `./index.ts:1176` keeps `avgLoss` signed, `metrics.ts:296` reports a
   * positive magnitude — so this is a choice, not an inheritance. Signed wins because it
   * makes `netPnl === grossProfit + grossLoss` hold, and because every loss-side figure here
   * can then go straight into `toneFor`/`signTone` and paint red without a call site
   * remembering to negate it. A magnitude misread as signed silently inflates a net; a signed
   * value misread as a magnitude shows a minus sign where none was expected, which is caught
   * by looking at it.
   */
  grossLoss: number;
  /** `grossProfit + grossLoss`. Reads: `realisedPnl`, `fee`. */
  netPnl: number;
  /**
   * Summed `realisedPnl` before costs, over trades with a known outcome only, so that
   * `netPnl === pnlBeforeFees + totalFees` holds. Reads: `realisedPnl`.
   */
  pnlBeforeFees: number;
  /**
   * Summed `fee`, signed, so costs are negative. Covers the same trades as `pnlBeforeFees`
   * and for the same reason, which means it understates what the account actually paid
   * whenever `tradesWithUnknownPnl` or `unmatchedPositions` is above zero: those fills cost
   * real money, but attributing it here would break the reconciliation identity and leave a
   * net that no longer equals its own parts. Reads: `fee`.
   */
  totalFees: number;
  /** Mean net P&L of winning trades, or null when there are none. */
  averageWin: number | null;
  /** Mean net P&L of losing trades — negative, per `grossLoss` above — or null when none. */
  averageLoss: number | null;
  /** Mean net P&L across every trade with a known outcome, or null when there are none. */
  averageTrade: number | null;
  /** Best single round turn's net P&L, or null when no trade won. */
  largestWin: number | null;
  /** Worst single round turn's net P&L, negative, or null when no trade lost. */
  largestLoss: number | null;
  /**
   * Gross profit over the magnitude of gross loss. Dimensionless, so render it with `ratio()`
   * and never with `percent()` or `currency()`.
   *
   * NOT NULLABLE, AND NON-FINITE ON PURPOSE — this field deliberately does not follow the
   * nullable rule the rest of this type follows, and the module header argues why.
   * `POSITIVE_INFINITY` when there is no gross loss to divide by and there was a profit: the
   * factor is genuinely unbounded, and `ratio()` prints `∞`. `NaN` when there is nothing to
   * divide at all — no measured trades, or nothing but scratches, where the ratio is `0/0` —
   * and `ratio()` prints an em dash. This is the same pair `statsFromR` (`./index.ts:115-120`)
   * and `buildDashboard` (`:1161-1166`) return, and `src/routes/dashboard.tsx:135-149` records
   * the reasoning.
   *
   * The two sentinels are opposite claims and must not be collapsed by a caller either. `∞`
   * says every measured trade won; `—` says nothing is known. `profitFactorTone`
   * (`src/components/ui/metric-card.tsx:62-66`) reads any non-finite value as "no losing trades
   * yet", which is right for the first and a lie for the second, so gate the empty state on the
   * counts — `winningTrades === 0 && losingTrades === 0 && breakEvenTrades === 0` — before
   * calling it, exactly as `dashboard.tsx:150-158` gates on `hasTrades`.
   *
   * A record of nothing but losers is a finite `0`, not a sentinel: zero gross profit against a
   * real gross loss is a measured result, and the same figure `./index.ts` would report.
   */
  profitFactor: number;

  /* ---- activity ---- */

  /**
   * Trades per day across the observed window, to one decimal, or null when fewer than two
   * trades were counted. One trade establishes a point, not a span, and any rate derived from
   * it would be an artefact of the window definition rather than a fact about the trader.
   * Reads: `executedAt`.
   */
  tradesPerDay: number | null;
  /**
   * Days spanned by the counted trades, as elapsed whole days plus one, so a day's trading
   * spans 1 rather than 0.3.
   *
   * Deliberately not calendar days in the viewer's timezone: `executedAt` is UTC, and
   * bucketing by local date would make a trader's frequency change when they travel. Null
   * when fewer than two trades were counted. `./index.ts:729-732` refuses to state a weekly
   * rate over a window shorter than two weeks; the same caution applies to a daily rate read
   * off a handful of days, which is why `totalTrades` is returned beside this.
   */
  observedDays: number | null;
  /** Earliest and latest `executedAt` among counted trades, or null when there are none. */
  firstExecutionAt: string | null;
  lastExecutionAt: string | null;
}

/** What `buildProviderRoundTrips` found, including what it had to set aside. */
export interface ProviderRoundTripGrouping {
  trades: ProviderRoundTrip[];
  ungroupedExecutions: number;
  unmatchedPositions: number;
}

/**
 * Group fills into closed round turns, keeping the ones that could not be grouped visible.
 *
 * Insertion order of positions is preserved rather than sorted, so a caller that wants
 * chronological trades sorts them explicitly instead of depending on `Map` iteration order
 * happening to agree with the order rows arrived in.
 */
export function buildProviderRoundTrips(
  executions: readonly ProviderExecution[],
): ProviderRoundTripGrouping {
  const groups = new Map<string, ProviderExecution[]>();
  let ungroupedExecutions = 0;

  for (const execution of executions) {
    const key = execution.positionExternalId;
    // An empty string is treated as absent alongside null. The column is nullable text with
    // no default, and a provider that sends "" rather than omitting the field would otherwise
    // collapse every unrelated deal into one enormous phantom position.
    if (key === null || key === "") {
      ungroupedExecutions += 1;
      continue;
    }
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [execution]);
    else bucket.push(execution);
  }

  const trades: ProviderRoundTrip[] = [];
  let unmatchedPositions = 0;

  for (const [positionExternalId, fills] of groups) {
    let signedQuantity = 0;
    let fees = 0;
    let pnlBeforeFees = 0;
    let reportedPnl = 0;
    let symbol = "";
    let firstMs = Number.POSITIVE_INFINITY;
    let lastMs = Number.NEGATIVE_INFINITY;
    let openedAt = "";
    let closedAt = "";

    for (const fill of fills) {
      // `quantity` is a positive magnitude and `side` carries the direction — `dealRow` writes
      // MT5's `volume` unchanged at `ingest-rows.ts:252`. Taking the magnitude anyway means a
      // provider that ever signed its volume cannot flip a group's flatness test and smuggle
      // an open position in as a completed trade.
      const volume = Math.abs(fill.quantity);
      signedQuantity += fill.side === "buy" ? volume : -volume;
      fees += fill.fee;
      if (fill.realisedPnl !== null) {
        pnlBeforeFees += fill.realisedPnl;
        reportedPnl += 1;
      }
      if (symbol === "") symbol = fill.symbol;

      // An unparseable timestamp is skipped rather than allowed to become NaN, which would
      // spread through both bounds and take the whole trade-frequency figure with it.
      const ms = Date.parse(fill.executedAt);
      if (!Number.isFinite(ms)) continue;
      if (ms < firstMs) {
        firstMs = ms;
        openedAt = fill.executedAt;
      }
      if (ms > lastMs) {
        lastMs = ms;
        closedAt = fill.executedAt;
      }
    }

    if (Math.abs(signedQuantity) > FLAT_EPSILON) {
      unmatchedPositions += 1;
      continue;
    }

    const known = reportedPnl > 0;
    trades.push({
      positionExternalId,
      symbol,
      fills: fills.length,
      pnlBeforeFees: known ? pnlBeforeFees : null,
      fees,
      // Costs still apply to a trade whose profit was never reported, but a fee total on its
      // own is not a result, so the trade stays unmeasured rather than being booked as a loss
      // of exactly its commission.
      pnl: known ? pnlBeforeFees + fees : null,
      openedAt,
      closedAt,
    });
  }

  return { trades, ungroupedExecutions, unmatchedPositions };
}

/**
 * Every provider-execution metric, from one pass over the trader's fills.
 *
 * Pure: no database, no clock, no network. The same array always produces the same result,
 * which is what makes the hand-computed cases in `tests/analysis/providerStats.test.ts` an
 * independent check rather than a restatement of this code.
 */
export function computeProviderExecutionStats(
  executions: readonly ProviderExecution[],
): ProviderExecutionStats {
  const { trades, ungroupedExecutions, unmatchedPositions } = buildProviderRoundTrips(executions);

  let winningTrades = 0;
  let losingTrades = 0;
  let breakEvenTrades = 0;
  let tradesWithUnknownPnl = 0;

  let grossProfit = 0;
  let grossLoss = 0;
  let pnlBeforeFees = 0;
  let totalFees = 0;

  let largestWin: number | null = null;
  let largestLoss: number | null = null;

  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;
  let firstExecutionAt: string | null = null;
  let lastExecutionAt: string | null = null;

  for (const trade of trades) {
    const openedMs = Date.parse(trade.openedAt);
    if (Number.isFinite(openedMs) && openedMs < firstMs) {
      firstMs = openedMs;
      firstExecutionAt = trade.openedAt;
    }
    const closedMs = Date.parse(trade.closedAt);
    if (Number.isFinite(closedMs) && closedMs > lastMs) {
      lastMs = closedMs;
      lastExecutionAt = trade.closedAt;
    }

    if (trade.pnl === null) {
      tradesWithUnknownPnl += 1;
      continue;
    }

    totalFees += trade.fees;
    pnlBeforeFees += trade.pnlBeforeFees ?? 0;

    // Strictly greater and strictly less, with a flat zero falling through to neither, which
    // is the branching `signTone` at `src/components/ui/metric-card.tsx:42-43` calls
    // "deliberately identical to `toneFor`'s".
    if (trade.pnl > 0) {
      winningTrades += 1;
      grossProfit += trade.pnl;
      if (largestWin === null || trade.pnl > largestWin) largestWin = trade.pnl;
    } else if (trade.pnl < 0) {
      losingTrades += 1;
      grossLoss += trade.pnl;
      if (largestLoss === null || trade.pnl < largestLoss) largestLoss = trade.pnl;
    } else {
      breakEvenTrades += 1;
    }
  }

  const decided = winningTrades + losingTrades + breakEvenTrades;
  const netPnl = grossProfit + grossLoss;

  // Every division below is reached only when its divisor has already been proven non-zero,
  // in the manner of `./probability.ts:60-61` — the guard is a branch on the count rather
  // than a rescue applied to a result that has already gone non-finite.
  const observedDays =
    trades.length >= 2 && Number.isFinite(firstMs) && Number.isFinite(lastMs)
      ? Math.floor((lastMs - firstMs) / MS_PER_DAY) + 1
      : null;

  return {
    executionsRead: executions.length,
    ungroupedExecutions,
    unmatchedPositions,

    totalTrades: trades.length,
    winningTrades,
    losingTrades,
    breakEvenTrades,
    tradesWithUnknownPnl,

    winRate: decided > 0 ? round((winningTrades / decided) * 100, 1) : null,

    grossProfit: round(grossProfit),
    grossLoss: round(grossLoss),
    netPnl: round(netPnl),
    pnlBeforeFees: round(pnlBeforeFees),
    totalFees: round(totalFees),
    averageWin: winningTrades > 0 ? round(grossProfit / winningTrades) : null,
    averageLoss: losingTrades > 0 ? round(grossLoss / losingTrades) : null,
    averageTrade: decided > 0 ? round(netPnl / decided) : null,
    largestWin: largestWin === null ? null : round(largestWin),
    largestLoss: largestLoss === null ? null : round(largestLoss),
    /*
     * The one field allowed to be non-finite, and the only one whose formatter can carry it:
     * `ratio()` guards with `Number.isFinite` (`src/lib/format.ts:67`) where `percent` and
     * `currency` do not.
     *
     * `grossLoss` is negative here, so `< 0` means real losses were measured and the division
     * is safe. Otherwise the denominator is zero and the numerator decides which fact it is:
     * unbounded when something was won, undefined when nothing was — which covers both an empty
     * input and a record of nothing but scratches, since both are `0/0`. Identical to
     * `./index.ts:115-120` and `:1161-1166`; the header argues why the pair is kept rather than
     * collapsed into one null.
     *
     * The sentinel is chosen by a branch on the counts, not rescued from a division that has
     * already gone non-finite — the same discipline as every other guard in this function.
     */
    profitFactor:
      grossLoss < 0
        ? round(grossProfit / Math.abs(grossLoss), 2)
        : grossProfit > 0
          ? Number.POSITIVE_INFINITY
          : Number.NaN,

    tradesPerDay: observedDays === null ? null : round(trades.length / observedDays, 1),
    observedDays,
    firstExecutionAt,
    lastExecutionAt,
  };
}
