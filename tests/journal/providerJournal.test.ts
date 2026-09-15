/*
 * `src/lib/analysis/providerJournal.ts` — turning a broker's fills into journal entries.
 *
 * WHY THIS NEEDS TESTS
 * Like providerStats, every mistake here is a plausible-looking number rather than a crash,
 * and this module writes those numbers into the trader's permanent record. Four falsehoods
 * are pinned:
 *
 *   1. Direction inferred from P&L. A losing long and a winning short both have a negative
 *      relationship between "bought" and "made money", and reading direction off the money
 *      would mislabel exactly the trades a review most needs read right. Direction must come
 *      from the SIDE of the opening fill and nothing else — the losing-long case exists to
 *      break any implementation that reaches for the pnl sign.
 *   2. A price that is not volume-weighted. A position opened in two tranches at different
 *      prices has one entry price, the volume-weighted one; averaging the prices or taking
 *      the first fill would misstate it.
 *   3. An unmeasured trade filed as a zero. A round turn whose P&L the broker never reported
 *      must be rejected, not booked as a break-even — the latter drags the win rate down for
 *      a gap in the data. A genuine zero-P&L trade, by contrast, IS filed as break-even.
 *   4. A note that trips the CSV importer's dedupe. tradeImport scans notes for `Ticket <n>`,
 *      so a provider note must never match that regex.
 *
 * Expected values are computed by hand in the comment above each case from the fixture
 * figures, so a wrong implementation disagrees with the test rather than the test agreeing
 * with whatever the code currently returns.
 *
 * Relative import, not `@/` — tsconfig.tests.json declares no path aliases, the same reason
 * stated at the head of providerStats.test.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  mapProviderTradesToJournal,
  type ProviderJournalCandidate,
} from "../../src/lib/analysis/providerJournal.ts";
import type { ProviderExecution } from "../../src/lib/types/providers.ts";

/** One fill. Defaults to an opening buy reporting no profit, as MT5 books an entry deal. */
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

const NO_FILED: ReadonlySet<string> = new Set<string>();

function mapOne(executions: ProviderExecution[], alreadyFiled: ReadonlySet<string> = NO_FILED) {
  return mapProviderTradesToJournal(executions, {
    accountId: "acct-1",
    accountLabel: "IC Markets Live",
    alreadyFiled,
  });
}

/** The single candidate for a position id, asserted to exist. */
function candidate(
  executions: ProviderExecution[],
  positionExternalId: string,
): ProviderJournalCandidate {
  const found = mapOne(executions).candidates.find(
    (c) => c.providerPositionExternalId === positionExternalId,
  );
  if (!found) throw new Error(`expected a candidate for ${positionExternalId}`);
  return found;
}

describe("mapProviderTradesToJournal", () => {
  /*
   * A winning long. Buy 1 lot in at 1.10000 (09:00), sell 1 lot out at 1.10500 (10:00),
   * broker books +50 on the close. Flat, so it is a completed trade.
   *   direction  = opening side is buy      -> "long"
   *   entry/exit = 1.10000 / 1.10500        (one fill each, VWAP is the price)
   *   size       = 1 (opening volume)
   *   pnl        = 50 -> outcome "win"
   *   session    = opened 09:00 UTC, 7 <= 9 < 12 -> "London"
   *   date       = the close, 10:00
   */
  test("maps a winning long from the opening side, not the P&L", () => {
    const executions = [
      fill({
        externalId: "a-in",
        positionExternalId: "pa",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "a-out",
        positionExternalId: "pa",
        side: "sell",
        price: 1.105,
        realisedPnl: 50,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pa");
    expect(c.direction).toBe("long");
    expect(c.entry).toBe(1.1);
    expect(c.exit).toBe(1.105);
    expect(c.positionSize).toBe(1);
    expect(c.pnl).toBe(50);
    expect(c.outcome).toBe("win");
    expect(c.session).toBe("London");
    expect(c.instrument).toBe("EUR/USD");
    expect(c.date).toBe("2026-01-05T10:00:00.000Z");
    expect(c.providerAccountId).toBe("acct-1");
  });

  /*
   * The pin for falsehood #1. A LOSING long: buy in at 1.10000, sell out at 1.09500, broker
   * books -50. The money is negative, but the trade was still a long — a naive
   * `pnl < 0 ? "short" : "long"` would call it a short here. Direction must stay "long" and
   * the outcome must be "loss".
   */
  test("a losing long is still long — direction never comes from P&L", () => {
    const executions = [
      fill({
        externalId: "b-in",
        positionExternalId: "pb",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "b-out",
        positionExternalId: "pb",
        side: "sell",
        price: 1.095,
        realisedPnl: -50,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pb");
    expect(c.direction).toBe("long");
    expect(c.outcome).toBe("loss");
    expect(c.pnl).toBe(-50);
  });

  /*
   * A short. Sell 1 lot in at 1.10000 (09:00), buy 1 lot out at 1.09500 (10:00), +60 booked.
   * The opening side is sell, so direction is "short"; entry is the sell price, exit the buy.
   */
  test("maps a short from a sell-opened position", () => {
    const executions = [
      fill({
        externalId: "c-in",
        positionExternalId: "pc",
        side: "sell",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "c-out",
        positionExternalId: "pc",
        side: "buy",
        price: 1.095,
        realisedPnl: 60,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pc");
    expect(c.direction).toBe("short");
    expect(c.entry).toBe(1.1);
    expect(c.exit).toBe(1.095);
    expect(c.outcome).toBe("win");
  });

  /*
   * The pin for falsehood #2. Opened in two tranches — 1 lot at 1.10000 and 1 lot at 1.12000 —
   * then closed 2 lots at 1.15000, +60 booked.
   *   entry = (1*1.10000 + 1*1.12000) / 2 = 1.11000   (volume-weighted, not first-fill)
   *   exit  = 1.15000
   *   size  = 2 lots opened
   */
  test("entry price is volume-weighted across partial opening fills", () => {
    const executions = [
      fill({
        externalId: "d-in1",
        positionExternalId: "pd",
        side: "buy",
        quantity: 1,
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "d-in2",
        positionExternalId: "pd",
        side: "buy",
        quantity: 1,
        price: 1.12,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:30:00.000Z",
      }),
      fill({
        externalId: "d-out",
        positionExternalId: "pd",
        side: "sell",
        quantity: 2,
        price: 1.15,
        realisedPnl: 60,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pd");
    expect(c.direction).toBe("long");
    expect(c.entry).toBe(1.11);
    expect(c.exit).toBe(1.15);
    expect(c.positionSize).toBe(2);
    expect(c.pnl).toBe(60);
  });

  /*
   * The pin for falsehood #3, half one. A flat position whose fills BOTH report a null P&L:
   * completeness holds (volumes cancel) but no profit was ever reported, so providerStats
   * returns pnl = null and this must be REJECTED, never filed as 0.
   */
  test("rejects a round turn the broker reported no P&L for", () => {
    const executions = [
      fill({
        externalId: "e-in",
        positionExternalId: "pe",
        side: "buy",
        price: 1.1,
        realisedPnl: null,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "e-out",
        positionExternalId: "pe",
        side: "sell",
        price: 1.105,
        realisedPnl: null,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const { candidates, rejected } = mapOne(executions);
    expect(candidates.find((c) => c.providerPositionExternalId === "pe")).toBeUndefined();
    expect(rejected.some((r) => r.positionExternalId === "pe")).toBe(true);
  });

  /*
   * The pin for falsehood #3, half two. A genuine scratch — buy in and sell out at the same
   * price, both fills reporting 0 (not null) — IS a measured trade and is filed as break-even.
   * This is the trade the null case must not be confused with.
   */
  test("a genuine zero-P&L trade is filed as break-even, not rejected", () => {
    const executions = [
      fill({
        externalId: "f-in",
        positionExternalId: "pf",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "f-out",
        positionExternalId: "pf",
        side: "sell",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pf");
    expect(c.pnl).toBe(0);
    expect(c.outcome).toBe("breakeven");
  });

  /*
   * alreadyFiled is the read-side dedupe. A position in that set is skipped — it appears in
   * neither candidates nor rejected, because skipping an already-journalled trade is the
   * idempotent path working, not a failure to map.
   */
  test("skips positions already filed, and does not report them as rejected", () => {
    const executions = [
      fill({
        externalId: "g-in",
        positionExternalId: "pg",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "g-out",
        positionExternalId: "pg",
        side: "sell",
        price: 1.105,
        realisedPnl: 50,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const { candidates, rejected } = mapOne(executions, new Set(["pg"]));
    expect(candidates).toHaveLength(0);
    expect(rejected).toHaveLength(0);
  });

  /*
   * Session comes from the OPEN, in UTC. Opened 02:00 UTC, and 2 < 7, so "Asia" — regardless
   * of when it closed.
   */
  test("session is derived from the opening hour in UTC", () => {
    const executions = [
      fill({
        externalId: "h-in",
        positionExternalId: "ph",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T02:00:00.000Z",
      }),
      fill({
        externalId: "h-out",
        positionExternalId: "ph",
        side: "sell",
        price: 1.105,
        realisedPnl: 20,
        executedAt: "2026-01-05T15:00:00.000Z",
      }),
    ];
    expect(candidate(executions, "ph").session).toBe("Asia");
  });

  /*
   * The pin for falsehood #4. The note must not match the `Ticket <n>` regex tradeImport
   * dedupes CSV rows on, and the entry must carry the honesty markers of a reconstructed
   * trade: no rules, zero risk %, zero R.
   */
  test("notes never match the CSV importer's ticket regex, and carry no invented discipline", () => {
    const executions = [
      fill({
        externalId: "i-in",
        positionExternalId: "pi",
        side: "buy",
        price: 1.1,
        realisedPnl: 0,
        executedAt: "2026-01-05T09:00:00.000Z",
      }),
      fill({
        externalId: "i-out",
        positionExternalId: "pi",
        side: "sell",
        price: 1.105,
        realisedPnl: 50,
        executedAt: "2026-01-05T10:00:00.000Z",
      }),
    ];
    const c = candidate(executions, "pi");
    expect(/\bticket\s+\S+/i.test(c.notes)).toBe(false);
    expect(c.rulesFollowed).toHaveLength(0);
    expect(c.riskPct).toBe(0);
    expect(c.rMultiple).toBe(0);
    expect(c.adherenceScore).toBe(0);
    expect(c.strategyName).toBe("Discretionary");
  });
});
