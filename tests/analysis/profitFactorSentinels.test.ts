/*
 * Profit factor's non-finite sentinels, in `src/lib/analysis/index.ts`.
 *
 * WHY THIS NEEDS TESTS
 * Profit factor is gross win over gross loss, so it is dimensionless — a ratio. Both
 * functions here used to return the *numerator* when the denominator was zero, which is a
 * units error rather than a rounding one: `buildDashboard` reported a £4,200 winning streak
 * with no losses as "profit factor 4200", and `statsFromR` reported a run of winners with no
 * losers as its net R through the same field. Both numbers look plausible on a dashboard and
 * neither is a profit factor. A ratio with an undefined denominator has to be a sentinel, not
 * the numerator restated in the numerator's own units.
 *
 * So two sentinels, and they say different things. `POSITIVE_INFINITY` means "wins, and
 * nothing lost to divide by" — genuinely unbounded, which `ratio()` in lib/format prints as
 * `∞`. `NaN` means "nothing to divide" — no win and no loss, which `ratio()` prints as an em
 * dash. Collapsing them into one value would let a brand-new account with zero trades claim
 * an infinite edge.
 *
 * WHAT THIS FILE GUARDS AGAINST
 * The change that introduced these sentinels shipped with no test, which means the whole
 * suite stays green if someone reverts it. Two plausible, well-meant edits would do it: a
 * `Number.isFinite` clamp added to "fix" an `∞` on screen, or an empty-sample guard that
 * returns 0 early. Either one silently restores a currency figure to a ratio field. That is
 * why the Infinity cases assert `Number.isFinite(...) === false` *as well as* the value, and
 * why one case pins `not.toBe(4200)` against the exact fixture from the original bug report —
 * a clamp that produced any finite number would still have to get past that line.
 *
 * The ordinary mixed-sample cases are here for the opposite reason: they fail if a future fix
 * to the sentinels breaks the path that actually has a denominator.
 *
 * Imported by relative path with the `.ts` extension, not `@/` — `tsconfig.tests.json`
 * declares no path aliases on purpose, so an alias here would typecheck and then fail to
 * resolve under Bun. Same convention as `providerStats.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { buildDashboard, statsFromR } from "../../src/lib/analysis/index.ts";
import type { JournalEntry } from "../../src/lib/types/index.ts";

/** Fixed so the 30-day `netPnl` window is deterministic; every fixture date sits inside it. */
const NOW = new Date("2026-03-01T12:00:00.000Z");

/**
 * One journal entry, carrying a P&L and nothing else of interest.
 *
 * `outcome` is derived from `pnl` rather than defaulted, because an entry whose `pnl` is
 * +200 and whose `outcome` says "loss" is a fixture that could pass for the wrong reason —
 * `buildDashboard` reads `pnl` for profit factor but `outcome` for its streaks.
 */
function entry(opts: { id: string; pnl: number; date?: string }): JournalEntry {
  return {
    id: opts.id,
    date: opts.date ?? "2026-02-10T09:00:00.000Z",
    instrument: "EUR/USD",
    direction: "long",
    strategyName: "Breakout",
    entry: 1.1,
    exit: 1.1,
    positionSize: 1,
    riskPct: 1,
    rMultiple: 0,
    pnl: opts.pnl,
    outcome: opts.pnl > 0 ? "win" : opts.pnl < 0 ? "loss" : "breakeven",
    session: "London",
    adherenceScore: 100,
    rulesFollowed: [],
    notes: "",
    marketConditions: "",
    aiReview: "",
    source: "manual",
    images: [],
  };
}

/*
 * `statsFromR` is exported directly (`src/lib/analysis/index.ts:81`), so it is called here
 * rather than reached through a caller. It takes R-multiples, so its gross figures are in R
 * and the units error it used to commit was reporting net R as a ratio.
 */
describe("statsFromR profit factor sentinels", () => {
  test("wins with no losing trade are unbounded, not the gross win restated", () => {
    // Twelve winners, no losers: grossWin 18.4R, grossLoss 0.
    //   18.4/0 is unbounded, so POSITIVE_INFINITY. The pre-fix code returned round(grossWin),
    //   i.e. 18.4 — this record's net R wearing a ratio's clothes, and the exact figure named
    //   in the comment above the implementation.
    const rs = [2, 1.5, 1.5, 2, 1, 1.4, 2, 1.5, 1.1, 2, 1.4, 1];
    const stats = statsFromR(rs);

    expect(stats.trades).toBe(12);
    expect(stats.winRate).toBe(100);
    expect(stats.netR).toBe(18.4);
    expect(stats.profitFactor).toBe(Number.POSITIVE_INFINITY);
    // Asserted separately so a clamp to any finite value fails here even if it somehow
    // satisfied the line above.
    expect(Number.isFinite(stats.profitFactor)).toBe(false);
    // The bug by name: the field must not carry the gross win, which is also the net R here.
    expect(stats.profitFactor).not.toBe(18.4);
  });

  test("a sample of nothing but scratches has no ratio to state", () => {
    // Three trades that each closed at exactly 0R. grossWin 0, grossLoss 0, so `0/0` — NaN,
    // which `ratio()` renders as an em dash.
    //
    // This is the ONLY way to reach the NaN branch in `statsFromR`: the empty-array early
    // return at index.ts:82-84 intercepts `[]` and answers 0 before this expression runs
    // (pinned below), so the branch needs a non-empty sample in which no element is > 0 and
    // none is < 0 — i.e. every trade exactly 0R.
    const stats = statsFromR([0, 0, 0]);

    expect(stats.trades).toBe(3);
    expect(stats.netR).toBe(0);
    // A scratch is a known outcome that is not a win, so the win rate is 0% — distinct from
    // the profit factor, which is genuinely unknown.
    expect(stats.winRate).toBe(0);
    expect(stats.profitFactor).toBeNaN();
    expect(Number.isNaN(stats.profitFactor)).toBe(true);
  });

  test("an empty sample answers 0, from the early return rather than the sentinels", () => {
    // Measured, not assumed: `statsFromR([])` never reaches the profit-factor expression. The
    // early return hands back a zeroed RStats, so the third state of this field is 0 — and it
    // disagrees with `buildDashboard`, which answers NaN for its own empty input. Pinned so
    // that the disagreement is visible to whoever next unifies these two functions, instead
    // of being discovered by changing one of them.
    const stats = statsFromR([]);

    expect(stats.trades).toBe(0);
    expect(stats.profitFactor).toBe(0);
    expect(Number.isFinite(stats.profitFactor)).toBe(true);
  });

  test("a mixed sample still produces an ordinary finite ratio", () => {
    // The regression guard for the normal path: +2R and +1R against -1.5R.
    //   grossWin 3, grossLoss 1.5, profitFactor 3/1.5 = 2 exactly.
    //   netR 1.5, winRate 2/3 = 66.7.
    const stats = statsFromR([2, 1, -1.5]);

    expect(stats.trades).toBe(3);
    expect(stats.netR).toBe(1.5);
    expect(stats.winRate).toBe(66.7);
    expect(stats.profitFactor).toBe(2);
    expect(Number.isFinite(stats.profitFactor)).toBe(true);
  });
});

/*
 * `buildDashboard` is exported directly (`src/lib/analysis/index.ts:1094`). Its signature is
 * `(entries, strategies, startingEquity, now)`; `strategies` is passed empty throughout
 * because profit factor is computed from `entry.pnl` alone, and the `byStrategy` block
 * flat-maps an unmatched `strategyId` away rather than throwing. `now` is injected so the
 * 30-day window cannot drift with the clock.
 *
 * This one works in account currency, which is what makes the original bug so legible: the
 * field is a ratio and the pre-fix code filled it with pounds.
 */
describe("buildDashboard profit factor sentinels", () => {
  test("a winning streak with no losses is unbounded, not £4,200", () => {
    // Two winners and no losers: grossWin 4200, grossLoss 0.
    //   4200/0 is unbounded, so POSITIVE_INFINITY, which `ratio()` prints as `∞`.
    const snapshot = buildDashboard(
      [entry({ id: "j1", pnl: 2500 }), entry({ id: "j2", pnl: 1700 })],
      [],
      10_000,
      NOW,
    );

    expect(snapshot.accountEquity).toBe(14_200);
    expect(snapshot.winRate).toBe(100);
    expect(snapshot.profitFactor).toBe(Number.POSITIVE_INFINITY);
    expect(Number.isFinite(snapshot.profitFactor)).toBe(false);
    /*
     * The bug this file exists for, named: "profit factor 4200" was a currency amount in a
     * dimensionless field, and it is the one wrong answer that looks most like a right one.
     * Any clamp or guard that reinstates the gross win fails on this line.
     */
    expect(snapshot.profitFactor).not.toBe(4200);
  });

  test("a brand-new account with no trades claims no edge at all", () => {
    // An empty journal: grossWin 0 and grossLoss 0, so `0/0` — NaN, an em dash on screen.
    // Note this is where the two functions part company: the same expression answers NaN for
    // an empty input here, while `statsFromR` answers 0 from its early return. Without the
    // `grossWin > 0` test this case would fall to Infinity and a zero-trade account would
    // advertise an unbounded edge.
    const snapshot = buildDashboard([], [], 10_000, NOW);

    expect(snapshot.performanceStats.totalTrades).toBe(0);
    expect(snapshot.profitFactor).toBeNaN();
    expect(Number.isNaN(snapshot.profitFactor)).toBe(true);
  });

  test("a journal of nothing but break-evens has no ratio either", () => {
    // Two trades that closed flat. There are trades, so this is not the empty case, but
    // still nothing won and nothing lost: `0/0` — NaN.
    const snapshot = buildDashboard(
      [entry({ id: "j1", pnl: 0 }), entry({ id: "j2", pnl: 0 })],
      [],
      10_000,
      NOW,
    );

    expect(snapshot.performanceStats.totalTrades).toBe(2);
    expect(snapshot.accountEquity).toBe(10_000);
    expect(snapshot.profitFactor).toBeNaN();
    expect(Number.isNaN(snapshot.profitFactor)).toBe(true);
  });

  test("a mixed journal still produces an ordinary finite ratio", () => {
    // The regression guard for the normal path: +200 and +100 against -150.
    //   grossWin 300, grossLoss 150, profitFactor 300/150 = 2 exactly.
    //   netPnl 150 — asserted to show all three dates really are inside the 30-day window,
    //   so the ratio is computed over the whole fixture and not a filtered part of it.
    const snapshot = buildDashboard(
      [
        entry({ id: "j1", pnl: 200, date: "2026-02-10T09:00:00.000Z" }),
        entry({ id: "j2", pnl: 100, date: "2026-02-18T09:00:00.000Z" }),
        entry({ id: "j3", pnl: -150, date: "2026-02-24T09:00:00.000Z" }),
      ],
      [],
      10_000,
      NOW,
    );

    expect(snapshot.performanceStats.totalTrades).toBe(3);
    expect(snapshot.netPnl).toBe(150);
    expect(snapshot.accountEquity).toBe(10_150);
    expect(snapshot.winRate).toBe(66.7);
    expect(snapshot.profitFactor).toBe(2);
    expect(Number.isFinite(snapshot.profitFactor)).toBe(true);
  });
});
