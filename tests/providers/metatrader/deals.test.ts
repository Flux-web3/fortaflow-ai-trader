/**
 * Deals — the fork where one connector array becomes fills and money movements.
 *
 * `history_deals_get()` returns eighteen `type` values and only two are trades. The tests
 * below pin, per type, which of the two collections a row lands in and what kind it
 * carries, because a type dropped on the floor is a ledger that will not reconcile
 * against the broker's own `balance` and no way to see which row is missing.
 *
 * TWO THINGS IN HERE WERE RED ON PURPOSE AND BOTH HAVE NOW BEEN RULED ON
 * The order-id fallback in "the pairing key on a fill" is deleted, because the code it covered
 * is deleted: it was MT4-only and nothing can push an MT4 row. The two dividend types moved out
 * of "the types FortaFlow has no kind for" and into their own block asserting `funding`, which
 * is what the mapper does and — see the reasoning there — what the schema means. Neither was
 * weakened to make a suite green: one behaviour no longer exists, and the other was
 * reclassified deliberately, with the branch's two load-bearing details pinned alongside it.
 */

import { describe, expect, test } from "bun:test";

import { deal } from "./fixtures.ts";
import type { ConnectorDeal } from "../../../supabase/functions/integrations/providers/metatrader/payloads.ts";
import type { DealMapContext } from "../../../supabase/functions/integrations/providers/metatrader/map/deals.ts";
import {
  mapDeal,
  mapDeals,
} from "../../../supabase/functions/integrations/providers/metatrader/map/deals.ts";

/**
 * The whole context now: one currency and no platform.
 *
 * `platform` is gone because every platform branch in this directory is gone with it, and
 * `specs` is gone because the connector sends no symbol specifications — `symbolRef` works
 * from the name. What is left is the one thing a deal genuinely cannot supply: every money
 * figure on it is denominated in the deposit currency and none of them says which.
 */
const usd: DealMapContext = { accountCurrency: "USD" };

describe("the pairing key on a fill", () => {
  const pairingKey = (overrides: Partial<ConnectorDeal>) =>
    mapDeal(deal(overrides), usd).execution?.positionExternalId;

  test("reads the deal's own position ticket when it is there", () => {
    expect(pairingKey({ positionId: "46648037" })).toBe("46648037");
  });

  // REMOVED: "falls back to the order id for a deal with no positionId".
  // It asserted the MT4-only fallback in `positionIdFor(deal, platform)`, and both the helper
  // and its platform argument were deleted with the MetaApi/MT4 pull path — `MetaTrader5` cannot
  // attach to an MT4 terminal and `metatrader4` is not in `MODULES` in `providers/index.ts`, so
  // no wire path can produce a row that reaches it. It was also one of two contradictory
  // assertions about the identical input `{ positionId: null, order: "46648037" }`; the platform
  // argument was the only thing that told them apart, and the surviving one below is the live
  // MT5 behaviour. A read-only MQL4 EA connector is a later phase of the plan, at which point
  // the behaviour and this test come back together. This is a deliberate coverage reduction.

  test("does not fall back to the order id", () => {
    // MT5 has a real position object. An absent ticket there means the deal belongs to
    // no position, and inventing one from the order id would fabricate a round turn.
    expect(pairingKey({ positionId: null, order: "46648037" })).toBeNull();
  });

  test("returns null when the deal names neither a position nor an order", () => {
    const bare = mapDeal(deal({ positionId: null, order: null }), usd).execution;
    expect(bare?.positionExternalId).toBeNull();
    expect(bare?.orderExternalId).toBeNull();
  });
});

describe("the two deal types that are fills", () => {
  test("DEAL_TYPE_BUY becomes an execution on the buy side", () => {
    const mapped = mapDeal(deal({ type: "DEAL_TYPE_BUY" }), usd);
    expect(mapped.execution?.side).toBe("buy");
  });

  test("DEAL_TYPE_SELL becomes an execution on the sell side", () => {
    const mapped = mapDeal(deal({ type: "DEAL_TYPE_SELL" }), usd);
    expect(mapped.execution?.side).toBe("sell");
  });

  test.each([
    "DEAL_TYPE_BALANCE",
    "DEAL_TYPE_CREDIT",
    "DEAL_TYPE_CHARGE",
    "DEAL_TYPE_CORRECTION",
    "DEAL_TYPE_BONUS",
    "DEAL_TYPE_COMMISSION",
    "DEAL_TYPE_COMMISSION_DAILY",
    "DEAL_TYPE_COMMISSION_MONTHLY",
    "DEAL_TYPE_COMMISSION_AGENT_DAILY",
    "DEAL_TYPE_COMMISSION_AGENT_MONTHLY",
    "DEAL_TYPE_INTEREST",
    "DEAL_TYPE_BUY_CANCELED",
    "DEAL_TYPE_SELL_CANCELED",
    "DEAL_DIVIDEND",
    "DEAL_DIVIDEND_FRANKED",
    "DEAL_TAX",
  ] as const)("%s produces no execution", (type) => {
    // Sixteen of the eighteen types move money without trading. A phantom fill in the
    // history would be worse than a movement nobody looks at.
    expect(mapDeal(deal({ type }), usd).execution).toBeNull();
  });

  test("a deal with no type at all produces no execution", () => {
    expect(mapDeal(deal({ type: null }), usd).execution).toBeNull();
  });
});

describe("the execution a fill produces", () => {
  const fill = mapDeal(
    deal({ type: "DEAL_TYPE_BUY", volume: 0.01, commission: -0.42, profit: 12.5 }),
    {
      accountCurrency: "USD",
    },
  ).execution;

  test("quantity is the volume in lots, unmultiplied by any contract size", () => {
    // 0.01 lots is a real and common size. Multiplying by a contract size to reach units
    // needs a symbol specification the connector does not send, and would make the number
    // disagree with the one on the trader's own terminal, where they are right.
    expect(fill?.quantity).toBe(0.01);
  });

  test("fee is the commission, and never the swap", () => {
    // `DEAL_FEE` is folded in here too — it is a charge MT5 books separately and MetaApi had
    // no field for — but this row carries none, so what is asserted is the commission alone.
    // The sign convention on `DEAL_FEE` is flagged unverified in `map/deals.ts`; asserting a
    // value for it here would promote that guess to a fact the suite defends.
    expect(fill?.fee).toBe(-0.42);
  });

  test("feeCurrency comes from the account, because the deal never says", () => {
    // Every money figure on a deal is denominated in the deposit currency and none of
    // them says so. Without the context a fee is a number with no unit.
    expect(fill?.feeCurrency).toBe("USD");
  });

  test("quoteQuantity is null rather than volume times price", () => {
    // `volume * price` is not a notional in the quote asset for anything but a
    // contract-size-1 instrument. Null is the honest answer.
    expect(fill?.quoteQuantity).toBeNull();
  });

  test("liquidity is unknown, because MetaTrader has no maker/taker concept", () => {
    expect(fill?.liquidity).toBe("unknown");
  });

  test("realisedPnl is the deal's profit and the order id is preserved", () => {
    expect(fill?.realisedPnl).toBe(12.5);
    expect(fill?.orderExternalId).toBe("46648037");
  });
});

describe("a balance operation is a deposit, a withdrawal or neither", () => {
  const balanceOf = (profit: number) =>
    mapDeal(deal({ type: "DEAL_TYPE_BALANCE", profit }), usd).transactions;

  test("a positive profit on DEAL_TYPE_BALANCE is a deposit", () => {
    // MetaTrader does not say which it was. The sign of `profit` is the only signal.
    const [row] = balanceOf(500);
    expect(row?.kind).toBe("deposit");
    expect(row?.amount).toBe(500);
  });

  test("a negative profit on DEAL_TYPE_BALANCE is a withdrawal", () => {
    const [row] = balanceOf(-250);
    expect(row?.kind).toBe("withdrawal");
    expect(row?.amount).toBe(-250);
  });

  test("exactly zero is an adjustment, not a deposit of nothing", () => {
    const [row] = balanceOf(0);
    expect(row?.kind).toBe("adjustment");
  });

  test("the asset is the account currency", () => {
    const [row] = mapDeal(deal({ type: "DEAL_TYPE_BALANCE", profit: 500 }), {
      accountCurrency: "EUR",
    }).transactions;
    expect(row?.asset).toBe("EUR");
  });
});

describe("charges, taxes and interest", () => {
  test.each([
    "DEAL_TYPE_COMMISSION",
    "DEAL_TYPE_COMMISSION_DAILY",
    "DEAL_TYPE_COMMISSION_MONTHLY",
    "DEAL_TYPE_COMMISSION_AGENT_DAILY",
    "DEAL_TYPE_COMMISSION_AGENT_MONTHLY",
    "DEAL_TYPE_CHARGE",
    // MetaQuotes drops the `_TYPE_` infix on its last three enum members, so the tax type
    // really is `DEAL_TAX`. A mapper matching `DEAL_TYPE_TAX` would misfile every one.
    "DEAL_TAX",
  ] as const)("%s is a fee with no market attached", (type) => {
    const rows = mapDeal(deal({ type, profit: -3.5 }), usd).transactions;
    expect(rows).toHaveLength(1);
    // The fixture names AUDNZD and these rows still come out null, which is the point: the
    // branch overrides the market fields rather than passing the payload's through. A sweep
    // does not belong to a market, and a fee row keyed on one matches nothing.
    expect(rows[0]).toMatchObject({ kind: "fee", providerSymbol: null, symbol: null });
  });

  test("DEAL_TYPE_INTEREST is interest", () => {
    const rows = mapDeal(deal({ type: "DEAL_TYPE_INTEREST", profit: 1.2 }), usd).transactions;
    expect(rows[0]).toMatchObject({ kind: "interest", providerSymbol: null, symbol: null });
  });

  test("every movement is completed, because MT history has no pending", () => {
    const rows = mapDeal(deal({ type: "DEAL_TYPE_CHARGE", profit: -1 }), usd).transactions;
    expect(rows[0]?.status).toBe("completed");
  });
});

describe("the types FortaFlow has no kind for", () => {
  test.each([
    "DEAL_TYPE_CREDIT",
    "DEAL_TYPE_CORRECTION",
    "DEAL_TYPE_BONUS",
    "DEAL_TYPE_BUY_CANCELED",
    "DEAL_TYPE_SELL_CANCELED",
  ] as const)("%s is recorded as an adjustment rather than dropped", (type) => {
    const rows = mapDeal(deal({ type, profit: 10, comment: "" }), usd).transactions;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("adjustment");
  });

  test("a deal type MetaQuotes has not invented yet lands with its own name attached", () => {
    // The point of the default: a nineteenth type appears in the ledger carrying the
    // provider's wording instead of vanishing, so somebody can see what arrived.
    const future = deal({ type: "DEAL_TYPE_SOMETHING_NEW", profit: 4, comment: "" });
    const rows = mapDeal(future, usd).transactions;
    expect(rows[0]?.kind).toBe("adjustment");
    expect(rows[0]?.description).toBe("SOMETHING NEW");
  });

  test("the broker's own comment wins over the derived wording", () => {
    // `DEAL_COMMENT` is what the trader sees in their terminal, so it is what they should see
    // in FortaFlow. MetaApi served this as a second field, `brokerComment`, alongside its own
    // normalised one and the mapper preferred the broker's; the terminal only has the one, so
    // the preference collapsed into a single read rather than being lost.
    const rows = mapDeal(
      deal({ type: "DEAL_TYPE_CORRECTION", comment: "manual correction 4471" }),
      usd,
    ).transactions;
    expect(rows[0]?.description).toBe("manual correction 4471");
  });

  test("a cancelled deal says the broker cancelled an executed deal", () => {
    const rows = mapDeal(deal({ type: "DEAL_TYPE_BUY_CANCELED", comment: "" }), usd).transactions;
    expect(rows[0]?.description).toBe("BUY CANCELED (broker cancelled an executed deal)");
  });
});

/**
 * A dividend adjustment on a share CFD is `funding`, not `adjustment`.
 *
 * WHY THE EXPECTATION MOVED. `swapTransactions` in the same file (`map/deals.ts:287-300`)
 * already maps swap to `kind: "funding"`, and its own comment gives the rule: funding "is what
 * the exchange adapters put a perpetual's funding payment in, and swap is the same economic
 * thing under a broker's name for it." A share-CFD dividend adjustment is that same economic
 * category — a per-market amount received or paid for holding a position on an instrument
 * through a date. Leaving it in `adjustment` filed share-CFD holding income beside dealing-desk
 * corrections, where nothing computing the cost or yield of carry would find it. The old
 * `adjustment` expectation encoded the MetaApi-era fallthrough, not a decision.
 *
 * The last two tests pin the parts of that branch with teeth (`map/deals.ts:386-398`), because
 * they are what a future edit could silently break.
 */
describe("a dividend on a share CFD", () => {
  const dividend = (overrides: Partial<ConnectorDeal>) =>
    mapDeal(deal({ profit: 10, comment: "", symbol: "AAPL", ...overrides }), usd).transactions;

  test.each(["DEAL_DIVIDEND", "DEAL_DIVIDEND_FRANKED"] as const)(
    "%s is funding, in the same bucket as swap",
    (type) => {
      const rows = dividend({ type });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.kind).toBe("funding");
      // The market travels with it, unlike the commission sweeps: a dividend belongs to one
      // instrument and a carry figure per market is the whole reason to file it here.
      expect(rows[0]).toMatchObject({ providerSymbol: "AAPL", amount: 10 });
    },
  );

  test("fundingRate is null: a dividend is an amount per share, not a rate", () => {
    // Same absence as swap, for the same reason — the terminal publishes the money, never the
    // rate it applied — and a plausible number here would be attached to a historical row.
    expect(dividend({ type: "DEAL_DIVIDEND" })[0]).toMatchObject({ fundingRate: null });
  });

  test("a dividend with no symbol falls through to adjustment instead", () => {
    // The `&& deal.symbol` guard on the branch, and it is load-bearing rather than defensive:
    // `funding` types `providerSymbol`/`symbol` as non-null `string`, so the only way to write
    // a symbol-less dividend as funding is `""` — an unmatchable market column. `adjustment` is
    // where these rows lived anyway, so the fallthrough loses nothing.
    const rows = dividend({ type: "DEAL_DIVIDEND", symbol: "" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("adjustment");
  });
});

describe("swap on a trade deal is its own funding row", () => {
  const swapped = mapDeal(
    deal({ type: "DEAL_TYPE_BUY", swap: -1.37, commission: -0.42, symbol: "AUDNZD" }),
    usd,
  );

  test("a non-zero swap emits a second row alongside the execution", () => {
    expect(swapped.execution).not.toBeNull();
    expect(swapped.transactions).toHaveLength(1);
    expect(swapped.transactions[0]?.kind).toBe("funding");
  });

  test("the swap is not folded into the execution's fee", () => {
    // Swap is financing on a held position; commission is a cost per fill. A carry
    // trader's edge is the first and a scalper's cost is the second, and one column
    // holding both cannot answer either question.
    expect(swapped.execution?.fee).toBe(-0.42);
  });

  test("the funding row's id is the deal ticket suffixed :swap", () => {
    // The ticket is already the execution's externalId and the two rows live in
    // different tables keyed the same way. A stable suffix keeps the upsert idempotent.
    expect(swapped.transactions[0]?.externalId).toBe("33582357:swap");
  });

  test("the funding row keeps the market and refuses to invent a rate", () => {
    // `SYMBOL_SWAP_LONG` and `SYMBOL_SWAP_SHORT` are the rates configured on the symbol
    // *today*, not the rate applied to a deal eighteen months ago — and the connector does
    // not send them at all, so there is not even a wrong number available to put here.
    expect(swapped.transactions[0]).toMatchObject({
      providerSymbol: "AUDNZD",
      fundingRate: null,
      description: "Swap on AUDNZD",
    });
  });

  test("a zero swap emits no funding row", () => {
    expect(mapDeal(deal({ type: "DEAL_TYPE_BUY", swap: 0 }), usd).transactions).toHaveLength(0);
  });

  test("an absent swap emits no funding row", () => {
    const noSwap = deal({ type: "DEAL_TYPE_BUY", swap: null });
    expect(mapDeal(noSwap, usd).transactions).toHaveLength(0);
  });
});

describe("mapDeals over a page", () => {
  const page = [
    deal({ ticket: "1", type: "DEAL_TYPE_BUY", swap: -1 }),
    deal({ ticket: "2", type: "DEAL_TYPE_BALANCE", profit: 1000 }),
    deal({ ticket: "3", type: "DEAL_TYPE_SELL", swap: 0 }),
    deal({ ticket: "4", type: "DEAL_TYPE_COMMISSION_DAILY", profit: -6 }),
  ];
  const mapped = mapDeals(page, usd);

  test("splits one interleaved array into fills and movements", () => {
    expect(mapped.executions.map((row) => row.externalId)).toEqual(["1", "3"]);
    expect(mapped.transactions.map((row) => row.externalId)).toEqual(["1:swap", "2", "4"]);
  });

  test("every mapped row carries the original payload in raw", () => {
    // `raw` is the audit trail: it is what lets somebody answer "what did the broker
    // actually send" for a row whose mapping is disputed.
    for (const row of mapped.executions) expect(row.raw).toBe(page[Number(row.externalId) - 1]);
    expect(mapped.transactions[1]?.raw).toBe(page[1]);
  });

  test("an empty page produces two empty collections", () => {
    expect(mapDeals([], usd)).toEqual({ executions: [], transactions: [] });
  });
});

describe("the symbol on a fill", () => {
  test("derives the market from a plain pair name", () => {
    // There is no specification to consult any more, on any row. The connector sends
    // `positions_get`, `orders_get` and `history_deals_get` and nothing else, so `symbolRef`
    // works from the name for live rows and historical ones alike — which also retires the
    // 50-credit-per-symbol rate limit that used to make history the special case.
    const mapped = mapDeal(deal({ symbol: "AUDNZD" }), usd);
    expect(mapped.execution).toMatchObject({
      providerSymbol: "AUDNZD",
      symbol: "AUD/NZD",
      instrumentKind: "forex",
    });
  });

  test("strips a broker's suffix and still names the metal", () => {
    // The suffix is the broker's own tenant marker — `.pro`, `.raw`, `m` — and the
    // instrument underneath it is the same one. Keeping the raw name in `providerSymbol` is
    // what lets the next sync match the row; the normalised one is what a human reads.
    const mapped = mapDeal(deal({ symbol: "XAUUSD.pro" }), usd);
    expect(mapped.execution).toMatchObject({
      providerSymbol: "XAUUSD.pro",
      symbol: "XAU/USD",
      instrumentKind: "metal",
    });
  });
});
