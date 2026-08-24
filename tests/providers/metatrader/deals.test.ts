/**
 * Deals — the fork where one MetaApi array becomes fills and money movements.
 *
 * `GET /history-deals/...` returns eighteen `type` values and only two are trades. The
 * tests below pin, per type, which of the two collections a row lands in and what kind
 * it carries, because a type dropped on the floor is a ledger that will not reconcile
 * against the broker's own `balance` and no way to see which row is missing.
 *
 * The MT4/MT5 divergence in `positionIdFor` is tested first: it is the one behavioural
 * platform branch in the fill path, and getting it wrong makes every MT4 round turn
 * unpairable while looking like a working sync.
 */

import { describe, expect, test } from "bun:test";

import { deal, mt4Deal, specsFor, symbolSpec } from "./fixtures.ts";
import type { DealMapContext } from "../../../supabase/functions/integrations/providers/metatrader/map/deals.ts";
import {
  mapDeal,
  mapDeals,
  positionIdFor,
} from "../../../supabase/functions/integrations/providers/metatrader/map/deals.ts";

const mt5: DealMapContext = { platform: "mt5", accountCurrency: "USD" };
const mt4: DealMapContext = { platform: "mt4", accountCurrency: "USD" };

describe("positionIdFor — the pairing key, on two platforms", () => {
  test("reads MT5's own position ticket when it is there", () => {
    expect(positionIdFor(deal({ positionId: "46648037" }), "mt5")).toBe("46648037");
  });

  test("falls back to the order id for an MT4 deal with no positionId", () => {
    // In MT4 an open order *is* the position and one ticket identifies both, so the
    // order id is the closest thing MT4 has to a position identity.
    expect(positionIdFor(mt4Deal({ orderId: "46648037" }), "mt4")).toBe("46648037");
  });

  test("does not fall back to the order id on MT5", () => {
    // MT5 has a real position object. An absent ticket there means the deal belongs to
    // no position, and inventing one from the order id would fabricate a round turn.
    const orphan = mt4Deal({ orderId: "46648037", platform: "mt5" });
    expect(positionIdFor(orphan, "mt5")).toBeNull();
  });

  test("returns null when the deal names neither a position nor an order", () => {
    const { orderId: _dropped, ...bare } = mt4Deal();
    expect(positionIdFor(bare, "mt4")).toBeNull();
    expect(positionIdFor(bare, "mt5")).toBeNull();
  });
});

describe("the two deal types that are fills", () => {
  test("DEAL_TYPE_BUY becomes an execution on the buy side", () => {
    const mapped = mapDeal(deal({ type: "DEAL_TYPE_BUY" }), mt5);
    expect(mapped.execution?.side).toBe("buy");
  });

  test("DEAL_TYPE_SELL becomes an execution on the sell side", () => {
    const mapped = mapDeal(deal({ type: "DEAL_TYPE_SELL" }), mt5);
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
    expect(mapDeal(deal({ type }), mt5).execution).toBeNull();
  });

  test("a deal with no type at all produces no execution", () => {
    const { type: _dropped, ...untyped } = deal();
    expect(mapDeal(untyped, mt5).execution).toBeNull();
  });
});

describe("the execution a fill produces", () => {
  const fill = mapDeal(
    deal({ type: "DEAL_TYPE_BUY", volume: 0.01, commission: -0.42, profit: 12.5 }),
    { ...mt5, accountCurrency: "USD" },
  ).execution;

  test("quantity is the volume in lots, unmultiplied by any contract size", () => {
    // 0.01 lots is a real and common size. Multiplying by `contractSize` to reach units
    // needs a spec the history endpoint does not serve, and would make the number
    // disagree with the one on the trader's own terminal, where they are right.
    expect(fill?.quantity).toBe(0.01);
  });

  test("fee is the commission and nothing else", () => {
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
    mapDeal(deal({ type: "DEAL_TYPE_BALANCE", profit }), mt5).transactions;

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
      ...mt5,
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
    // MetaApi drops the `_TYPE_` infix on its last three enum members, so the tax type
    // really is `DEAL_TAX`. A mapper matching `DEAL_TYPE_TAX` would misfile every one.
    "DEAL_TAX",
  ] as const)("%s is a fee with no market attached", (type) => {
    const rows = mapDeal(deal({ type, profit: -3.5 }), mt5).transactions;
    expect(rows).toHaveLength(1);
    // The symbol is absent on all five sweep types, so the market fields are null
    // rather than "" — a fee row keyed on an empty symbol matches nothing.
    expect(rows[0]).toMatchObject({ kind: "fee", providerSymbol: null, symbol: null });
  });

  test("DEAL_TYPE_INTEREST is interest", () => {
    const rows = mapDeal(deal({ type: "DEAL_TYPE_INTEREST", profit: 1.2 }), mt5).transactions;
    expect(rows[0]).toMatchObject({ kind: "interest", providerSymbol: null, symbol: null });
  });

  test("every movement is completed, because MT history has no pending", () => {
    const rows = mapDeal(deal({ type: "DEAL_TYPE_CHARGE", profit: -1 }), mt5).transactions;
    expect(rows[0]?.status).toBe("completed");
  });
});

describe("the types FortaFlow has no kind for", () => {
  test.each([
    "DEAL_TYPE_CREDIT",
    "DEAL_TYPE_CORRECTION",
    "DEAL_TYPE_BONUS",
    "DEAL_DIVIDEND",
    "DEAL_DIVIDEND_FRANKED",
    "DEAL_TYPE_BUY_CANCELED",
    "DEAL_TYPE_SELL_CANCELED",
  ] as const)("%s is recorded as an adjustment rather than dropped", (type) => {
    const rows = mapDeal(deal({ type, profit: 10, comment: "", brokerComment: "" }), mt5)
      .transactions;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("adjustment");
  });

  test("a deal type MetaApi has not invented yet lands with its own name attached", () => {
    // The point of the default: a nineteenth type appears in the ledger carrying the
    // provider's wording instead of vanishing, so somebody can see what arrived.
    const future = deal({
      type: "DEAL_TYPE_SOMETHING_NEW" as never,
      profit: 4,
      comment: "",
      brokerComment: "",
    });
    const rows = mapDeal(future, mt5).transactions;
    expect(rows[0]?.kind).toBe("adjustment");
    expect(rows[0]?.description).toBe("SOMETHING NEW");
  });

  test("the broker's own comment wins over the derived wording", () => {
    // `brokerComment` is what the trader sees in their terminal, so it is what they
    // should see in FortaFlow.
    const rows = mapDeal(
      deal({ type: "DEAL_TYPE_CORRECTION", brokerComment: "manual correction 4471" }),
      mt5,
    ).transactions;
    expect(rows[0]?.description).toBe("manual correction 4471");
  });

  test("a cancelled deal says the broker cancelled an executed deal", () => {
    const rows = mapDeal(
      deal({ type: "DEAL_TYPE_BUY_CANCELED", comment: "", brokerComment: "" }),
      mt5,
    ).transactions;
    expect(rows[0]?.description).toBe("BUY CANCELED (broker cancelled an executed deal)");
  });
});

describe("swap on a trade deal is its own funding row", () => {
  const swapped = mapDeal(
    deal({ type: "DEAL_TYPE_BUY", swap: -1.37, commission: -0.42, symbol: "AUDNZD" }),
    mt5,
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

  test("the funding row's id is the deal id suffixed :swap", () => {
    // The deal id is already the execution's externalId and the two rows live in
    // different tables keyed the same way. A stable suffix keeps the upsert idempotent.
    expect(swapped.transactions[0]?.externalId).toBe("33582357:swap");
  });

  test("the funding row keeps the market and refuses to invent a rate", () => {
    // `swapLong`/`swapShort` on the spec are today's configured rates, not the rate
    // applied to a deal eighteen months ago.
    expect(swapped.transactions[0]).toMatchObject({
      providerSymbol: "AUDNZD",
      fundingRate: null,
      description: "Swap on AUDNZD",
    });
  });

  test("a zero swap emits no funding row", () => {
    expect(mapDeal(deal({ type: "DEAL_TYPE_BUY", swap: 0 }), mt5).transactions).toHaveLength(0);
  });

  test("an absent swap emits no funding row", () => {
    const { swap: _dropped, ...noSwap } = deal({ type: "DEAL_TYPE_BUY" });
    expect(mapDeal(noSwap, mt5).transactions).toHaveLength(0);
  });
});

describe("mapDeals over a page", () => {
  const page = [
    deal({ id: "1", type: "DEAL_TYPE_BUY", swap: -1 }),
    deal({ id: "2", type: "DEAL_TYPE_BALANCE", profit: 1000 }),
    deal({ id: "3", type: "DEAL_TYPE_SELL", swap: 0 }),
    deal({ id: "4", type: "DEAL_TYPE_COMMISSION_DAILY", profit: -6 }),
  ];
  const mapped = mapDeals(page, mt5);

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
    expect(mapDeals([], mt5)).toEqual({ executions: [], transactions: [] });
  });
});

describe("the symbol on a fill", () => {
  test("uses the broker's specification when the caller cached one", () => {
    const mapped = mapDeal(deal({ symbol: "AUDNZD" }), {
      ...mt5,
      specs: specsFor(symbolSpec()),
    });
    expect(mapped.execution).toMatchObject({
      providerSymbol: "AUDNZD",
      symbol: "AUD/NZD",
      instrumentKind: "forex",
    });
  });

  test("falls back to the name when it has none, which is the history case", () => {
    // Fetching a specification per historical symbol costs 50 rate-limit credits each
    // on a backfill that may name hundreds, so history rows go through the heuristic.
    const mapped = mapDeal(deal({ symbol: "XAUUSD.pro" }), mt4);
    expect(mapped.execution).toMatchObject({
      providerSymbol: "XAUUSD.pro",
      symbol: "XAU/USD",
      instrumentKind: "metal",
    });
  });
});
