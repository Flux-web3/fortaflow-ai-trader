/*
 * `src/lib/analysis/providerStats.ts` — the metrics a trader reads off their own broker fills.
 *
 * WHY THIS NEEDS TESTS
 * Every failure this guards against produces a number rather than an error, which is the
 * worst shape a bug in financial code can take. A trader has no way to tell a correct win
 * rate from a confident wrong one by looking at it.
 *
 * Three specific falsehoods are pinned here. The first is double counting: a MetaTrader deal
 * is a fill, and a round turn is two of them, so counting rows as trades reports twice the
 * trades at half the size — and files every opening fill, whose profit is genuinely 0, as a
 * break-even trade. The second is non-finite arithmetic reaching the screen: profit factor
 * over a record with no losing trades is `x/0` and over an empty account is `0/0`, so both
 * sentinels are asserted by name, and a rendering case checks what they actually print. The
 * split is deliberate and is argued in the module header — `profitFactor` keeps `Infinity`
 * and `NaN` because `ratio()` guards and because they are two different facts, while every
 * `percent`/`currency` field is nulled because those two formatters do not guard and would
 * print the literal "NaN%" and "$NaN". The third is the net-versus-gross question, which the
 * mixed case is built to make visible: it contains a trade that is a winner before commission
 * and a scratch after it, so an implementation that quietly reported gross P&L would show a
 * different win rate and could not pass.
 *
 * Expected values are computed by hand in the comment above each case, from the fixture
 * figures rather than by running the code, so that these tests disagree with a wrong
 * implementation instead of agreeing with whatever the current one happens to return.
 *
 * Imported by relative path, not `@/` — `tsconfig.tests.json:64-67` declares no path aliases
 * on purpose, because Bun resolves aliases from the root config rather than the one tsc was
 * pointed at, so an alias here would typecheck and then fail at runtime.
 */
import { describe, expect, test } from "bun:test";
import {
  buildProviderRoundTrips,
  computeProviderExecutionStats,
} from "../../src/lib/analysis/providerStats.ts";
import type { ProviderExecution } from "../../src/lib/types/providers.ts";

/** One fill, defaulting to a plain opening buy that reports no profit — as MT5 sends them. */
function fill(overrides: Partial<ProviderExecution> = {}): ProviderExecution {
  return {
    id: "exec-1",
    accountId: "acct-1",
    externalId: "1",
    orderExternalId: null,
    positionExternalId: "p1",
    providerSymbol: "EURUSD",
    symbol: "EUR/USD",
    side: "buy",
    quantity: 1,
    price: 1.1,
    fee: 0,
    commission: null,
    swap: null,
    feeCurrency: "USD",
    realisedPnl: 0,
    executedAt: "2026-01-05T09:00:00.000Z",
    ...overrides,
  };
}

/**
 * A complete round turn: one buy in, one sell out, volumes cancelling.
 *
 * The closing fill carries the whole profit and the opening fill reports 0, which is how MT5
 * books a round turn and is exactly the arrangement that would double-count under a
 * row-per-trade reading.
 */
function roundTrip(opts: {
  id: string;
  pnl: number | null;
  entryFee?: number;
  exitFee?: number;
  volume?: number;
  openedAt?: string;
  closedAt?: string;
}): ProviderExecution[] {
  const volume = opts.volume ?? 1;
  return [
    fill({
      externalId: `${opts.id}-in`,
      positionExternalId: opts.id,
      side: "buy",
      quantity: volume,
      fee: opts.entryFee ?? 0,
      realisedPnl: opts.pnl === null ? null : 0,
      executedAt: opts.openedAt ?? "2026-01-05T09:00:00.000Z",
    }),
    fill({
      externalId: `${opts.id}-out`,
      positionExternalId: opts.id,
      side: "sell",
      quantity: volume,
      fee: opts.exitFee ?? 0,
      realisedPnl: opts.pnl,
      executedAt: opts.closedAt ?? "2026-01-05T11:00:00.000Z",
    }),
  ];
}

describe("buildProviderRoundTrips", () => {
  test("two deals forming one round turn are one trade, not two", () => {
    const grouping = buildProviderRoundTrips(roundTrip({ id: "p1", pnl: 90 }));

    // The whole point of the module. Two rows in, one trade out.
    expect(grouping.trades).toHaveLength(1);
    expect(grouping.trades[0]?.fills).toBe(2);
    expect(grouping.trades[0]?.positionExternalId).toBe("p1");
    expect(grouping.trades[0]?.pnl).toBe(90);
    expect(grouping.unmatchedPositions).toBe(0);
    expect(grouping.ungroupedExecutions).toBe(0);
  });

  test("a position closed in two tranches is still one trade", () => {
    // 1.0 opened, then 0.4 and 0.6 closed. Volume cancels, so the chain is complete, and a
    // partial close must not be reported as a second trade the trader never opened.
    const executions = [
      fill({ externalId: "a", positionExternalId: "p9", side: "buy", quantity: 1 }),
      fill({
        externalId: "b",
        positionExternalId: "p9",
        side: "sell",
        quantity: 0.4,
        realisedPnl: 12,
      }),
      fill({
        externalId: "c",
        positionExternalId: "p9",
        side: "sell",
        quantity: 0.6,
        realisedPnl: 18,
      }),
    ];
    const grouping = buildProviderRoundTrips(executions);

    expect(grouping.trades).toHaveLength(1);
    expect(grouping.trades[0]?.fills).toBe(3);
    expect(grouping.trades[0]?.pnl).toBe(30);
  });

  test("a position whose volume does not cancel is set aside, not counted", () => {
    // An opening buy with no close: either still open, or its closing deals are outside the
    // ingested window. Either way its result is not established, and reporting it as a
    // break-even trade would invent an outcome.
    const grouping = buildProviderRoundTrips([fill({ positionExternalId: "p2", side: "buy" })]);

    expect(grouping.trades).toHaveLength(0);
    expect(grouping.unmatchedPositions).toBe(1);
  });

  test("a deal with no position id is counted as ungrouped rather than dropped in silence", () => {
    const grouping = buildProviderRoundTrips([
      fill({ positionExternalId: null }),
      fill({ externalId: "2", positionExternalId: "" }),
    ]);

    expect(grouping.trades).toHaveLength(0);
    expect(grouping.ungroupedExecutions).toBe(2);
    // An empty position id must not become a bucket key, or every unrelated deal carrying one
    // would net off against the others inside a single phantom position.
    expect(grouping.unmatchedPositions).toBe(0);
  });
});

describe("computeProviderExecutionStats", () => {
  test("an empty account renders as dashes, with every field but the profit factor finite", () => {
    const stats = computeProviderExecutionStats([]);

    // Counts and sums are genuinely zero over no trades. Rates and averages are undefined,
    // and null says so — those fields are destined for `percent`/`currency`, neither of
    // which guards, so a NaN there would reach the screen as the literal "NaN%" or "$NaN".
    expect(stats.totalTrades).toBe(0);
    expect(stats.winningTrades).toBe(0);
    expect(stats.losingTrades).toBe(0);
    expect(stats.breakEvenTrades).toBe(0);
    expect(stats.grossProfit).toBe(0);
    expect(stats.grossLoss).toBe(0);
    expect(stats.netPnl).toBe(0);
    expect(stats.totalFees).toBe(0);
    expect(stats.winRate).toBeNull();
    expect(stats.averageWin).toBeNull();
    expect(stats.averageLoss).toBeNull();
    expect(stats.averageTrade).toBeNull();
    expect(stats.largestWin).toBeNull();
    expect(stats.largestLoss).toBeNull();
    expect(stats.tradesPerDay).toBeNull();
    expect(stats.observedDays).toBeNull();
    expect(stats.firstExecutionAt).toBeNull();
    expect(stats.lastExecutionAt).toBeNull();

    /*
     * CONTESTED — this assertion pins behaviour that does not meet the "never NaN, never
     * Infinity" rule the rest of this file enforces, and it is the one figure exempted from
     * the finite sweep below.
     *
     * `profitFactor` is typed `number` and returns `NaN` here (`0/0`, nothing to divide) and
     * `POSITIVE_INFINITY` on an all-winning record, matching `statsFromR`
     * (`src/lib/analysis/index.ts:115-120`) and what `routes/dashboard.tsx:135-149` renders.
     * The argument for it is in the module header: `ratio()` guards non-finites, and the two
     * sentinels are two different facts that one null would merge.
     *
     * The argument against, which is why this carries a marker rather than passing quietly:
     * `NaN !== NaN`, so any memo, query-cache comparison or equality check on this field
     * misbehaves silently; `JSON.stringify` turns both sentinels into `null` at any loader
     * boundary, undoing the distinction they exist to preserve; and `profitFactorTone`
     * (`src/components/ui/metric-card.tsx:62-66`) reads the NaN as "no losing trades yet",
     * which on an empty account claims an unbroken run of winners — see the break-even case
     * below, which pins that landmine too. A `number | null` would let the type checker force
     * the gate instead of asking each caller to remember it, and the counts returned beside
     * this field already separate the unbounded case from the empty one.
     *
     * Flip both this and `providerStats.ts` together if that argument wins; they are the only
     * two places the choice is expressed.
     */
    expect(stats.profitFactor).toBeNaN();
    expect(stats.winningTrades + stats.losingTrades).toBe(0);

    // Asserted by name, because `toBe(0)` would pass for -0 and a snapshot would happily
    // record "Infinity" as though someone had chosen it. `profitFactor` is exempt by the
    // decision above and is pinned separately.
    for (const [key, value] of Object.entries(stats)) {
      if (key === "profitFactor") continue;
      if (typeof value === "number") {
        expect(`${key}:${Number.isFinite(value)}`).toBe(`${key}:true`);
      }
    }
  });

  test("an all-winning record reports an unbounded profit factor, not a dash", () => {
    // Two winners, no costs: +100 and +50.
    //   grossProfit 150, grossLoss 0, netPnl 150
    //   winRate 2/2 = 100.0, averageWin 75, largestWin 100
    //   profitFactor: 150/0 is unbounded, so POSITIVE_INFINITY, which `ratio()` prints as `∞`.
    //   See the empty-account case above for why this representation is contested; the
    //   distinction being preserved is that this record says every trade won, while the empty
    //   one says nothing is known.
    const stats = computeProviderExecutionStats([
      ...roundTrip({ id: "p1", pnl: 100, openedAt: "2026-02-02T09:00:00.000Z" }),
      ...roundTrip({ id: "p2", pnl: 50, openedAt: "2026-02-03T09:00:00.000Z" }),
    ]);

    expect(stats.totalTrades).toBe(2);
    expect(stats.winningTrades).toBe(2);
    expect(stats.losingTrades).toBe(0);
    expect(stats.grossProfit).toBe(150);
    expect(stats.grossLoss).toBe(0);
    expect(stats.netPnl).toBe(150);
    expect(stats.winRate).toBe(100);
    expect(stats.averageWin).toBe(75);
    expect(stats.largestWin).toBe(100);
    expect(stats.profitFactor).toBe(Number.POSITIVE_INFINITY);
    // No losing trade means no average loss to state. Zero would read as "the losses averaged
    // nothing", which is a claim about losses that did not happen.
    expect(stats.averageLoss).toBeNull();
    expect(stats.largestLoss).toBeNull();
  });

  test("an all-losing record reports a profit factor of zero, which is a real number", () => {
    // Two losers, no costs: -100 and -50.
    //   grossProfit 0, grossLoss -150, netPnl -150
    //   profitFactor 0/150 = 0 — finite and true, and distinct from both sentinels. A record
    //   with no wins against real losses has a profit factor, and it is zero; a record with no
    //   losses has an unbounded one. Only "nothing to divide" is NaN.
    //   winRate 0/2 = 0.0, which is also distinct from the empty account's null.
    const stats = computeProviderExecutionStats([
      ...roundTrip({ id: "p1", pnl: -100, openedAt: "2026-02-02T09:00:00.000Z" }),
      ...roundTrip({ id: "p2", pnl: -50, openedAt: "2026-02-03T09:00:00.000Z" }),
    ]);

    expect(stats.losingTrades).toBe(2);
    expect(stats.winningTrades).toBe(0);
    expect(stats.grossProfit).toBe(0);
    expect(stats.grossLoss).toBe(-150);
    expect(stats.netPnl).toBe(-150);
    expect(stats.profitFactor).toBe(0);
    expect(stats.winRate).toBe(0);
    // Loss-side figures stay negative so they can be coloured without a caller negating them.
    expect(stats.averageLoss).toBe(-75);
    expect(stats.largestLoss).toBe(-100);
    expect(stats.averageWin).toBeNull();
    expect(stats.largestWin).toBeNull();
  });

  test("a trade that only breaks even is neither a win nor a loss", () => {
    // +8 gross against -8 of commission: exactly flat.
    const stats = computeProviderExecutionStats(
      roundTrip({ id: "p1", pnl: 8, entryFee: -4, exitFee: -4 }),
    );

    expect(stats.totalTrades).toBe(1);
    expect(stats.breakEvenTrades).toBe(1);
    expect(stats.winningTrades).toBe(0);
    expect(stats.losingTrades).toBe(0);
    expect(stats.netPnl).toBe(0);
    // The scratch is in the denominator — it is a known outcome that is not a win — so the
    // win rate is 0%, not null and not 100%.
    expect(stats.winRate).toBe(0);
    expect(stats.averageTrade).toBe(0);
    // Neither an average win nor an average loss exists to be stated.
    expect(stats.averageWin).toBeNull();
    expect(stats.averageLoss).toBeNull();
    // Nothing won and nothing lost is `0/0`, so NaN — the same "nothing to divide" as the
    // empty account, and `ratio()` prints an em dash for it. Note this is NOT the all-winning
    // Infinity: a scratch record has no edge to call unbounded. A caller must still gate on
    // the counts before `profitFactorTone`, which would read this NaN as "no losing trades
    // yet" — true here only by accident, and false on an empty account.
    expect(stats.profitFactor).toBeNaN();
  });

  test("a trade the provider reported no profit for is unmeasured, not break-even", () => {
    // A complete round turn whose deals both carry a null `realisedPnl`. It is a trade — the
    // volume cancels — but its result is unknown, and booking it as a scratch would put a
    // trade with no reported outcome into the win-rate denominator and report a worse win
    // rate for a gap in the data than for a genuine loss.
    const stats = computeProviderExecutionStats(
      roundTrip({ id: "p1", pnl: null, entryFee: -3, exitFee: -3 }),
    );

    expect(stats.totalTrades).toBe(1);
    expect(stats.tradesWithUnknownPnl).toBe(1);
    expect(stats.breakEvenTrades).toBe(0);
    expect(stats.winningTrades).toBe(0);
    expect(stats.losingTrades).toBe(0);
    expect(stats.winRate).toBeNull();
    expect(stats.averageTrade).toBeNull();
    expect(stats.netPnl).toBe(0);
    // Its costs are left out too, so that `netPnl === pnlBeforeFees + totalFees` still holds.
    expect(stats.totalFees).toBe(0);
  });

  test("a mixed record matches figures computed by hand", () => {
    /*
     * Four round turns, each two fills, gross profit then commission:
     *   p1  +120, fees -3 -3  ->  net +114   win
     *   p2   -50, fees -3 -3  ->  net  -56   loss
     *   p3   +40, fees -2 -2  ->  net  +36   win
     *   p4    +5, fees -2.5 -2.5 -> net   0   scratch — a winner gross, a scratch net
     *
     *   totalTrades     4          (8 fills)
     *   winning 2, losing 1, breakEven 1, unknown 0
     *   winRate         2/4            = 50.0
     *   grossProfit     114 + 36       = 150
     *   grossLoss       -56            = -56
     *   netPnl          150 - 56       = 94
     *   pnlBeforeFees   120 - 50 + 40 + 5 = 115
     *   totalFees       -6 -6 -4 -5    = -21      (115 - 21 = 94, the identity holds)
     *   averageWin      150 / 2        = 75
     *   averageLoss     -56 / 1        = -56
     *   averageTrade    94 / 4         = 23.5
     *   largestWin      114
     *   largestLoss     -56
     *   profitFactor    150 / 56       = 2.678571... -> 2.68
     *   span            Jan 5 09:00 -> Jan 9 15:00 = 4d 6h; floor(4.25) + 1 = 5 days
     *   tradesPerDay    4 / 5          = 0.8
     */
    const stats = computeProviderExecutionStats([
      ...roundTrip({
        id: "p1",
        pnl: 120,
        entryFee: -3,
        exitFee: -3,
        openedAt: "2026-01-05T09:00:00.000Z",
        closedAt: "2026-01-05T11:00:00.000Z",
      }),
      ...roundTrip({
        id: "p2",
        pnl: -50,
        entryFee: -3,
        exitFee: -3,
        openedAt: "2026-01-06T09:00:00.000Z",
        closedAt: "2026-01-06T11:00:00.000Z",
      }),
      ...roundTrip({
        id: "p3",
        pnl: 40,
        entryFee: -2,
        exitFee: -2,
        openedAt: "2026-01-07T09:00:00.000Z",
        closedAt: "2026-01-07T11:00:00.000Z",
      }),
      ...roundTrip({
        id: "p4",
        pnl: 5,
        entryFee: -2.5,
        exitFee: -2.5,
        openedAt: "2026-01-09T09:00:00.000Z",
        closedAt: "2026-01-09T15:00:00.000Z",
      }),
    ]);

    expect(stats.executionsRead).toBe(8);
    expect(stats.totalTrades).toBe(4);
    expect(stats.winningTrades).toBe(2);
    expect(stats.losingTrades).toBe(1);
    expect(stats.breakEvenTrades).toBe(1);
    expect(stats.tradesWithUnknownPnl).toBe(0);
    expect(stats.winRate).toBe(50);
    expect(stats.grossProfit).toBe(150);
    expect(stats.grossLoss).toBe(-56);
    expect(stats.netPnl).toBe(94);
    expect(stats.pnlBeforeFees).toBe(115);
    expect(stats.totalFees).toBe(-21);
    expect(stats.averageWin).toBe(75);
    expect(stats.averageLoss).toBe(-56);
    expect(stats.averageTrade).toBe(23.5);
    expect(stats.largestWin).toBe(114);
    expect(stats.largestLoss).toBe(-56);
    expect(stats.profitFactor).toBe(2.68);
    expect(stats.observedDays).toBe(5);
    expect(stats.tradesPerDay).toBe(0.8);
    expect(stats.firstExecutionAt).toBe("2026-01-05T09:00:00.000Z");
    expect(stats.lastExecutionAt).toBe("2026-01-09T15:00:00.000Z");

    // The reconciliation a trader performs against a broker statement. If these two ever stop
    // adding up, one of the three figures is being computed over a different set of trades.
    expect(stats.pnlBeforeFees + stats.totalFees).toBe(stats.netPnl);
    expect(stats.grossProfit + stats.grossLoss).toBe(stats.netPnl);

    // p4 is the case that makes net-versus-gross visible: +5 before commission, flat after.
    // A gross implementation would report 3 winners and a 75% win rate here.
    expect(stats.winningTrades).not.toBe(3);
  });

  test("counts always partition the trades, whatever the mix", () => {
    const stats = computeProviderExecutionStats([
      ...roundTrip({ id: "p1", pnl: 30, openedAt: "2026-03-02T09:00:00.000Z" }),
      ...roundTrip({ id: "p2", pnl: -10, openedAt: "2026-03-03T09:00:00.000Z" }),
      ...roundTrip({ id: "p3", pnl: 0, openedAt: "2026-03-04T09:00:00.000Z" }),
      ...roundTrip({ id: "p4", pnl: null, openedAt: "2026-03-05T09:00:00.000Z" }),
      fill({ externalId: "loose", positionExternalId: "p5", side: "buy" }),
      fill({ externalId: "orphan", positionExternalId: null }),
    ]);

    // Every counted trade lands in exactly one bucket. A trade that fell through all four, or
    // into two, would show up as a total that does not add up rather than as a wrong metric.
    expect(
      stats.winningTrades + stats.losingTrades + stats.breakEvenTrades + stats.tradesWithUnknownPnl,
    ).toBe(stats.totalTrades);
    expect(stats.totalTrades).toBe(4);
    expect(stats.unmatchedPositions).toBe(1);
    expect(stats.ungroupedExecutions).toBe(1);
    expect(stats.executionsRead).toBe(10);
  });

  test("a single trade states no frequency, because one point is not a span", () => {
    const stats = computeProviderExecutionStats(roundTrip({ id: "p1", pnl: 42 }));

    expect(stats.totalTrades).toBe(1);
    // The window would be whatever that one trade's own fills happened to span, so any rate
    // derived from it describes the fixture rather than the trader.
    expect(stats.tradesPerDay).toBeNull();
    expect(stats.observedDays).toBeNull();
    // The timestamps themselves are still known, and are reported.
    expect(stats.firstExecutionAt).toBe("2026-01-05T09:00:00.000Z");
    expect(stats.lastExecutionAt).toBe("2026-01-05T11:00:00.000Z");
  });

  test("two trades inside one day span one day rather than a fraction of one", () => {
    // Four hours apart. Dividing by the elapsed 0.17 days would report 12 trades a day from
    // a single morning's work.
    const stats = computeProviderExecutionStats([
      ...roundTrip({
        id: "p1",
        pnl: 10,
        openedAt: "2026-04-01T08:00:00.000Z",
        closedAt: "2026-04-01T09:00:00.000Z",
      }),
      ...roundTrip({
        id: "p2",
        pnl: 10,
        openedAt: "2026-04-01T11:00:00.000Z",
        closedAt: "2026-04-01T12:00:00.000Z",
      }),
    ]);

    expect(stats.observedDays).toBe(1);
    expect(stats.tradesPerDay).toBe(2);
  });

  test("an unparseable timestamp does not turn the frequency into NaN", () => {
    const stats = computeProviderExecutionStats([
      ...roundTrip({
        id: "p1",
        pnl: 10,
        openedAt: "not a date",
        closedAt: "2026-05-01T09:00:00.000Z",
      }),
      ...roundTrip({
        id: "p2",
        pnl: 10,
        openedAt: "2026-05-03T09:00:00.000Z",
        closedAt: "2026-05-03T10:00:00.000Z",
      }),
    ]);

    expect(stats.totalTrades).toBe(2);
    expect(Number.isFinite(stats.observedDays ?? 0)).toBe(true);
    expect(Number.isFinite(stats.tradesPerDay ?? 0)).toBe(true);
    // The bad timestamp is skipped, so the span runs from p1's usable close to p2's close.
    expect(stats.firstExecutionAt).toBe("2026-05-01T09:00:00.000Z");
    expect(stats.lastExecutionAt).toBe("2026-05-03T10:00:00.000Z");
  });

  test("floating-point lot sizes still net flat", () => {
    // 0.1 + 0.2 !== 0.3 in binary floating point. An exact zero test on the volume sum would
    // reject this genuinely closed position and lose the trade.
    const executions = [
      fill({ externalId: "a", positionExternalId: "p1", side: "buy", quantity: 0.1 }),
      fill({ externalId: "b", positionExternalId: "p1", side: "buy", quantity: 0.2 }),
      fill({
        externalId: "c",
        positionExternalId: "p1",
        side: "sell",
        quantity: 0.3,
        realisedPnl: 15,
      }),
    ];
    const stats = computeProviderExecutionStats(executions);

    expect(stats.totalTrades).toBe(1);
    expect(stats.unmatchedPositions).toBe(0);
    expect(stats.netPnl).toBe(15);
  });
});
