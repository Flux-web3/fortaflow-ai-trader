/**
 * The connector ingest mappers, against payloads shaped the way the connector sends them.
 *
 * WHY THIS FILE EXISTS
 * `ingest-rows.ts` had no coverage at all, and it shipped reading keys the connector does not
 * send. `side()` accepted `0`, `1` and the bare word "buy"; the connector emits
 * `"POSITION_TYPE_BUY"`. Nothing matched, every mapper returned null, and positions, orders
 * and executions were permanently empty while every ingest request returned 200 and a job row
 * reported success. There was no failing assertion anywhere in the suite, because there was no
 * assertion.
 *
 * So the rule these tests encode is narrow and worth stating: every payload below is spelled
 * the way `connector/fortaflow_connector/adapters/mt5.py` emits it, not the way this schema
 * names the column. `state` and not `status`, `volumeInitial` and not `volume`,
 * `priceStoplimit` with a lower-case `l`, `sl` and `tp` and not `stopLoss` and `takeProfit`. A
 * test written against the column names would have passed against the broken code.
 *
 * The legacy block is the other half of that. An out-of-repo connector built against the
 * earlier integer contract must keep working, so the integer and bare-word shapes are pinned
 * here rather than left to be discovered by whoever removes them.
 *
 * `accountRow` lives in `ingest-map.ts` and is tested here rather than in a second file: it is
 * the same request body being mapped by the same pass, and the environment assertion below is
 * the one that stops a demo account being recorded as live.
 */

import { describe, expect, mock, test } from "bun:test";

/*
 * `ingest-rows.ts` reaches `./shared.ts`, which imports `npm:@supabase/supabase-js` — a
 * specifier Bun cannot resolve. Registering it first and importing the modules under test
 * dynamically is the only way to execute them in this runner; a static import would be
 * hoisted above this call and fail. The same pattern, and the same reasoning, as
 * `tests/security/tenancy-boundary.test.ts:61-77`. `createClient` is never reached: the
 * mappers below are pure functions over a request body and touch no database at all, so a
 * call to it would mean a test had wandered somewhere it must not go.
 */
mock.module("npm:@supabase/supabase-js@2.112.3", () => ({
  createClient: () => {
    throw new Error(
      "A test tried to construct a real Supabase client. The ingest mappers are pure " +
        "functions over a request body and must never reach one.",
    );
  },
}));

const { dealRow, orderRow, positionRow } =
  await import("../../supabase/functions/connector/ingest-rows.ts");
const { accountRow } = await import("../../supabase/functions/connector/ingest-map.ts");

const NOW = "2026-09-10T12:00:00.000Z";

/**
 * One open position as `positions_get()` reports it, through the connector's mapping.
 *
 * `type` is a member name and there is no `side` key, which is the whole point. `sl`, `tp` and
 * the two costs are the fields `0012_mt5_connector.sql:205-213` added columns for and that
 * nothing was writing.
 */
const position = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticket: 302400123,
  symbol: "EURUSD.pro",
  type: "POSITION_TYPE_BUY",
  volume: 0.5,
  priceOpen: 1.0842,
  priceCurrent: 1.0871,
  sl: 1.078,
  tp: 1.095,
  swap: -2.31,
  commission: -3.5,
  profit: 145.0,
  magic: 224466,
  comment: "",
  time: 1757419200,
  timeUpdate: 1757422800,
  ...overrides,
});

/** One pending order. `volumeCurrent` is what is LEFT, so a partial fill is a subtraction. */
const order = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticket: 302400999,
  symbol: "XAUUSD.m",
  type: "ORDER_TYPE_BUY_LIMIT",
  state: "ORDER_STATE_PLACED",
  volumeInitial: 2,
  volumeCurrent: 1.5,
  priceOpen: 2410.5,
  priceStoplimit: 2408.25,
  sl: 2395.0,
  tp: 2460.0,
  timeSetup: 1757419200,
  timeDone: 0,
  ...overrides,
});

/** One deal, which is MetaTrader's word for a fill. */
const deal = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  ticket: 188200456,
  order: 302400999,
  positionId: 302400123,
  symbol: "EURUSD.pro",
  type: "DEAL_TYPE_SELL",
  entry: "DEAL_ENTRY_OUT",
  volume: 0.5,
  price: 1.0871,
  commission: -3.5,
  swap: -2.31,
  fee: -0.25,
  profit: 145.0,
  magic: 224466,
  comment: "sl 1.0780",
  time: 1757422800,
  ...overrides,
});

describe("positions, in the shape the connector sends", () => {
  test("POSITION_TYPE_BUY is a long, and the row is not dropped", () => {
    // ================== THE ASSERTION THIS FILE WAS WRITTEN FOR ==================
    // `positionSide` used to see `"POSITION_TYPE_BUY"`, match none of its four words,
    // return null, and `positionRow` dropped the row. Every position of every trader,
    // silently, on every sync. A non-null row here is the fix; the side is the reason it
    // has to be a real assertion and not a null check.
    // ============================================================================
    const row = positionRow(position(), NOW);
    expect(row).not.toBeNull();
    expect(row?.["side"]).toBe("long");
  });

  test("POSITION_TYPE_SELL is a short", () => {
    expect(positionRow(position({ type: "POSITION_TYPE_SELL" }), NOW)?.["side"]).toBe("short");
  });

  test("the four columns nothing was writing are written", () => {
    const row = positionRow(position(), NOW);
    // `sl`/`tp`, not `stopLoss`/`takeProfit`. The mapper read the second pair, the
    // connector sends the first, and the columns stayed null on every row ever stored.
    expect(row?.["stop_loss"]).toBe(1.078);
    expect(row?.["take_profit"]).toBe(1.095);
    // Signed as MetaTrader reports them. A carry trade earns swap, so the sign is a fact
    // about the position and not a presentation choice to normalise away here.
    expect(row?.["swap"]).toBe(-2.31);
    expect(row?.["commission"]).toBe(-3.5);
  });

  test("the ticket, volume and prices survive", () => {
    const row = positionRow(position(), NOW);
    expect(row?.["external_id"]).toBe("302400123");
    expect(row?.["quantity"]).toBe(0.5);
    expect(row?.["entry_price"]).toBe(1.0842);
    expect(row?.["mark_price"]).toBe(1.0871);
    expect(row?.["unrealised_pnl"]).toBe(145.0);
    // Epoch SECONDS, which a bare `new Date()` would date to 1970.
    expect(row?.["opened_at"]).toBe("2025-09-09T12:00:00.000Z");
  });

  test("the broker suffix is kept on provider_symbol and only the case is normalised", () => {
    const row = positionRow(position(), NOW);
    expect(row?.["provider_symbol"]).toBe("EURUSD.pro");
    expect(row?.["symbol"]).toBe("EURUSD.PRO");
  });

  test("a stop-loss of zero is stored as null, not as a stop at zero", () => {
    // MetaTrader spells "no stop set" as `0.0` and `0012_mt5_connector.sql:199-202`
    // declares these columns on the understanding that null means unset. A zero written
    // through would render as a real price: a position that reads as protected on the
    // screen and is not. `adapters/mt5.py:113-116` already nulls it before the push, so
    // this pins the behaviour for a payload that arrives from anywhere else.
    const row = positionRow(position({ sl: 0, tp: 0 }), NOW);
    expect(row?.["stop_loss"]).toBeNull();
    expect(row?.["take_profit"]).toBeNull();
  });

  test("a position with no symbol is skipped rather than stored under a blank one", () => {
    expect(positionRow(position({ symbol: null }), NOW)).toBeNull();
  });

  test("an unrecognised type is skipped rather than guessed", () => {
    // The connector emits JSON null for an enum value MetaQuotes has not documented
    // (`enums/_table.py:65-84`), so absence is what an unknown looks like on the wire.
    expect(positionRow(position({ type: null }), NOW)).toBeNull();
    expect(positionRow(position({ type: "POSITION_TYPE_SOMETHING_NEW" }), NOW)).toBeNull();
  });
});

describe("orders, in the shape the connector sends", () => {
  test("the type carries the side, because no order ever carries a side key", () => {
    // `orderRow` read `raw["side"]` with no fallback, and `_ORDER` in
    // `adapters/mt5.py:219-228` has no such field to read. Not one order was ever stored.
    const row = orderRow(order(), NOW);
    expect(row).not.toBeNull();
    expect(row?.["side"]).toBe("buy");
  });

  test("the nine order types decompose into this schema's type and side", () => {
    const shapeOf = (type: string) => {
      const row = orderRow(order({ type }), NOW);
      return { type: row?.["type"], side: row?.["side"] };
    };
    expect(shapeOf("ORDER_TYPE_BUY")).toEqual({ type: "market", side: "buy" });
    expect(shapeOf("ORDER_TYPE_SELL")).toEqual({ type: "market", side: "sell" });
    expect(shapeOf("ORDER_TYPE_BUY_LIMIT")).toEqual({ type: "limit", side: "buy" });
    expect(shapeOf("ORDER_TYPE_SELL_LIMIT")).toEqual({ type: "limit", side: "sell" });
    expect(shapeOf("ORDER_TYPE_BUY_STOP")).toEqual({ type: "stop", side: "buy" });
    expect(shapeOf("ORDER_TYPE_SELL_STOP")).toEqual({ type: "stop", side: "sell" });
    expect(shapeOf("ORDER_TYPE_BUY_STOP_LIMIT")).toEqual({ type: "stopLimit", side: "buy" });
    expect(shapeOf("ORDER_TYPE_SELL_STOP_LIMIT")).toEqual({ type: "stopLimit", side: "sell" });
    // A close-by reduces a long against a short and neither side is true of it. `side` is
    // `not null`, so the value is arbitrary-but-deterministic and `type: "other"` is the
    // flag that says so — the same answer `map/orders.ts:53-60` gives, which is what stops
    // one order being stored two ways depending on which mapper saw it.
    expect(shapeOf("ORDER_TYPE_CLOSE_BY")).toEqual({ type: "other", side: "buy" });
  });

  test("ORDER_STATE_PLACED is open, read from `state` and not from `status`", () => {
    expect(orderRow(order(), NOW)?.["status"]).toBe("open");
    expect(orderRow(order({ state: "ORDER_STATE_FILLED" }), NOW)?.["status"]).toBe("filled");
    expect(orderRow(order({ state: "ORDER_STATE_CANCELED" }), NOW)?.["status"]).toBe("cancelled");
    expect(orderRow(order({ state: "ORDER_STATE_PARTIAL" }), NOW)?.["status"]).toBe(
      "partiallyFilled",
    );
    // The three request states are in-flight bookkeeping: asked for, not yet answered.
    expect(orderRow(order({ state: "ORDER_STATE_REQUEST_ADD" }), NOW)?.["status"]).toBe("pending");
    // An unrecognised state does not drop the order — `status` has a safe member for it.
    expect(orderRow(order({ state: null }), NOW)?.["status"]).toBe("unknown");
  });

  test("quantity comes from volumeInitial, which is the only volume an order has", () => {
    // The mapper read `volume`. MetaTrader's order object has no such field, so every
    // order that did get stored was stored with a quantity of zero.
    expect(orderRow(order(), NOW)?.["quantity"]).toBe(2);
  });

  test("filled quantity is initial minus what is left, not what is left", () => {
    // `volumeCurrent` is the REMAINDER. Reading it as the fill inverts the answer on every
    // partially filled order — 2 lots placed with 1.5 left is 0.5 filled, not 1.5.
    expect(orderRow(order(), NOW)?.["filled_quantity"]).toBe(0.5);
    // Clamped: a remainder above the initial volume is arithmetically impossible and has
    // been seen from broker bridges, and a negative fill is a number nothing expects.
    expect(orderRow(order({ volumeCurrent: 9 }), NOW)?.["filled_quantity"]).toBe(0);
    // With no remainder to subtract the state decides. Treating absent as zero remaining
    // would report every cancelled pending order as completely filled.
    expect(orderRow(order({ volumeCurrent: null }), NOW)?.["filled_quantity"]).toBe(0);
    const done = order({ volumeCurrent: null, state: "ORDER_STATE_FILLED" });
    expect(orderRow(done, NOW)?.["filled_quantity"]).toBe(2);
  });

  test("stop_price reads priceStoplimit with a lower-case l", () => {
    // `_camel("price_stoplimit")` produces `priceStoplimit`, which
    // `connector/tests/test_adapter_mt5.py:176` pins. The mapper spelled it
    // `priceStopLimit` and therefore read nothing on every order.
    expect(orderRow(order(), NOW)?.["stop_price"]).toBe(2408.25);
    expect(orderRow(order({ priceStoplimit: 0 }), NOW)?.["stop_price"]).toBeNull();
  });

  test("the attached protective levels are written, and are not stop_price", () => {
    // `0012_mt5_connector.sql:215-222`: `stop_price` triggers the pending order into
    // existence, `sl`/`tp` are inherited by the position it becomes. Collapsing them makes
    // a stop-entry order with a protective stop look like one without.
    const row = orderRow(order(), NOW);
    expect(row?.["stop_loss"]).toBe(2395.0);
    expect(row?.["take_profit"]).toBe(2460.0);
    expect(row?.["stop_price"]).toBe(2408.25);
  });

  test("an order with no ticket is skipped, because external_id is not null", () => {
    expect(orderRow(order({ ticket: null }), NOW)).toBeNull();
    expect(orderRow(order({ symbol: null }), NOW)).toBeNull();
  });
});

describe("deals, in the shape the connector sends", () => {
  test("DEAL_TYPE_SELL is a sell, and the fill is stored", () => {
    const row = dealRow(deal(), NOW);
    expect(row).not.toBeNull();
    expect(row?.["side"]).toBe("sell");
    expect(dealRow(deal({ type: "DEAL_TYPE_BUY" }), NOW)?.["side"]).toBe("buy");
  });

  test("fee stays the sum, and the two components are now stored beside it", () => {
    // `fee` is UNCHANGED: commission + swap + the broker's own fee, signs as MetaTrader
    // reports them. A reader that adds all three would double-count, which is why the sum
    // keeps the name it already had rather than the components being subtracted out of it.
    const row = dealRow(deal(), NOW);
    expect(row?.["fee"]).toBeCloseTo(-6.06, 10);
    expect(row?.["commission"]).toBe(-3.5);
    expect(row?.["swap"]).toBe(-2.31);
  });

  test("commission and swap are null when the payload does not carry them", () => {
    // Nullable with no default in `0014_provider_read_surface.sql`, because zero would
    // assert the fill was free where null says it was never reported.
    const row = dealRow(deal({ commission: null, swap: null }), NOW);
    expect(row?.["commission"]).toBeNull();
    expect(row?.["swap"]).toBeNull();
    // The sum still treats an absent component as nothing, which is the existing contract.
    expect(row?.["fee"]).toBe(-0.25);
  });

  test("magic and comment reach their columns instead of stopping in raw", () => {
    const row = dealRow(deal(), NOW);
    // Text, not a bigint: MetaTrader declares `magic` `ulong` and an EA using a
    // hash-derived value would overflow a signed bigint on insert, silently rejecting
    // that trader's fills. See `0012_mt5_connector.sql:224-237`.
    expect(row?.["magic"]).toBe("224466");
    expect(row?.["comment"]).toBe("sl 1.0780");
  });

  test("the order and position a fill belongs to are kept as text", () => {
    const row = dealRow(deal(), NOW);
    expect(row?.["order_external_id"]).toBe("302400999");
    expect(row?.["position_external_id"]).toBe("302400123");
  });

  test("a non-trade deal is skipped, and that is the intended behaviour", () => {
    // A commission sweep moves money without trading. It has no side, and inventing one
    // to stop the skip would put a trade the trader never made into their history and
    // into every statistic derived from it. `provider_transactions` is where these belong
    // and this phase does not write it.
    expect(dealRow(deal({ type: "DEAL_TYPE_COMMISSION" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TYPE_COMMISSION_AGENT_DAILY" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TYPE_BALANCE" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TYPE_CHARGE" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TYPE_INTEREST" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_DIVIDEND" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TAX" }), NOW)).toBeNull();
  });

  test("a cancelled deal is not read as the trade whose name it starts with", () => {
    // ================== THE TRAP A PREFIX MATCH WOULD FALL INTO ==================
    // `DEAL_TYPE_BUY_CANCELED` begins with `DEAL_TYPE_BUY` and is not a buy — it is a
    // fill the server withdrew. Matching on a prefix, or on `includes("BUY")`, would
    // enter a withdrawn deal into a trader's history as a real one, at a real price, in
    // a P&L they will act on. The name table is explicit so that cannot happen.
    // ============================================================================
    expect(dealRow(deal({ type: "DEAL_TYPE_BUY_CANCELED" }), NOW)).toBeNull();
    expect(dealRow(deal({ type: "DEAL_TYPE_SELL_CANCELED" }), NOW)).toBeNull();
  });

  test("a deal with no ticket or no symbol is skipped", () => {
    expect(dealRow(deal({ ticket: null }), NOW)).toBeNull();
    expect(dealRow(deal({ symbol: null }), NOW)).toBeNull();
  });
});

/**
 * The shapes that worked before the member names were understood.
 *
 * A connector built against the earlier contract is running on somebody's machine and
 * cannot be updated by deploying this server. Removing either of these shapes would stop it
 * without any message saying why — the rows would simply stop being accepted and the counts
 * in the response would go to zero, which is exactly how the defect these tests were written
 * for behaved. Kept, and pinned here so that removing them is a decision rather than an
 * accident.
 */
describe("the older payload shapes, which must keep working", () => {
  test("MetaTrader's integer codes still map", () => {
    expect(positionRow(position({ type: 0 }), NOW)?.["side"]).toBe("long");
    expect(positionRow(position({ type: 1 }), NOW)?.["side"]).toBe("short");
    expect(dealRow(deal({ type: 0 }), NOW)?.["side"]).toBe("buy");
    expect(dealRow(deal({ type: 1 }), NOW)?.["side"]).toBe("sell");
  });

  test("the bare words still map, in any case", () => {
    expect(positionRow(position({ type: null, side: "buy" }), NOW)?.["side"]).toBe("long");
    expect(positionRow(position({ type: null, side: "SHORT" }), NOW)?.["side"]).toBe("short");
    expect(orderRow(order({ type: null, side: "sell" }), NOW)?.["side"]).toBe("sell");
  });

  test("an explicit side still wins over the type it sits beside", () => {
    // The fallback order is `side` then `type`, so a payload carrying both is answered by
    // the field that means the thing rather than by the field it is derived from.
    expect(orderRow(order({ side: "sell" }), NOW)?.["side"]).toBe("sell");
  });

  test("this schema's own vocabulary still maps, for a payload that speaks it", () => {
    // Such a payload has to carry `side` as well, and that is not a quirk of the mapper:
    // this schema splits what MetaTrader fuses. `"limit"` says nothing about direction
    // where `ORDER_TYPE_BUY_LIMIT` says both, so there is nothing for the fallback to
    // derive and the row is correctly dropped without one.
    const row = orderRow(order({ type: "limit", side: "buy", state: null, status: "filled" }), NOW);
    expect(row?.["type"]).toBe("limit");
    expect(row?.["side"]).toBe("buy");
    expect(row?.["status"]).toBe("filled");
    expect(orderRow(order({ type: "limit", state: null }), NOW)).toBeNull();
  });

  test("the older column-shaped keys still map", () => {
    const row = orderRow(
      order({ priceStoplimit: null, stopPrice: 1.5, volumeInitial: null, volume: 3 }),
      NOW,
    );
    expect(row?.["stop_price"]).toBe(1.5);
    expect(row?.["quantity"]).toBe(3);
    const filled = orderRow(order({ volumeFilled: 1.25 }), NOW);
    // An explicit fill is a direct answer and beats the subtraction, which is a derivation.
    expect(filled?.["filled_quantity"]).toBe(1.25);
  });
});

/**
 * The account snapshot.
 *
 * `tradeMode` is one of the six enum fields the connector forwards as a RAW INTEGER rather
 * than as a member name — `adapters/mt5.py:177` lists `trade_mode` in `_RAW_ENUM_ATTRS` and
 * `mt5.py:199` reads it with `_int` — so every case below passes a number, and the numbering
 * is the one `map/accounts.ts:62-64` transcribes.
 */
describe("the account snapshot", () => {
  const account = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    login: 367906877,
    name: "Will Turner",
    server: "ICMarketsSC-Demo",
    currency: "USD",
    company: "True ECN Trading Ltd",
    tradeMode: 0,
    leverage: 100,
    balance: 7319.9,
    equity: 7306.65,
    margin: 184.1,
    marginFree: 7120.22,
    marginLevel: 3967.58,
    profit: -13.25,
    ...overrides,
  });

  test("a demo account is recorded as demo and not as live", () => {
    // ================== THE ASSERTION THAT STOPS PRACTICE MONEY COUNTING ==================
    // The connector sends no `environment` field, so the old `oneOf(…, "live")` could only
    // ever return its default. Every demo account in the product was recorded as live, sat
    // beside the trader's real one with nothing distinguishing it, and was counted by any
    // rollup spanning environments — imaginary money in a real total.
    // =====================================================================================
    expect(accountRow(account(), NOW)?.["environment"]).toBe("demo");
  });

  test("a contest account is a demo account with a leaderboard", () => {
    // No real money is at risk, so `demo` and not `sandbox` — `sandbox` in this codebase
    // means an exchange's separate testnet host, which MetaTrader has no equivalent of.
    expect(accountRow(account({ tradeMode: 1 }), NOW)?.["environment"]).toBe("demo");
  });

  test("a real account is live", () => {
    expect(accountRow(account({ tradeMode: 2 }), NOW)?.["environment"]).toBe("live");
  });

  test("live stays the answer when nothing says otherwise", () => {
    // `environment` has no fourth "unknown" member, so one of the three has to be chosen
    // and this is the unchanged behaviour for a payload carrying no trade mode at all.
    expect(accountRow(account({ tradeMode: null }), NOW)?.["environment"]).toBe("live");
    expect(accountRow(account({ tradeMode: 47 }), NOW)?.["environment"]).toBe("live");
  });

  test("an explicit environment still wins", () => {
    expect(accountRow(account({ environment: "sandbox" }), NOW)?.["environment"]).toBe("sandbox");
  });

  test("margin level is read rather than computed", () => {
    // Equity/margin_used is undefined at zero margin and brokers apply their own rounding,
    // so a derived figure would disagree with the number on the trader's own terminal.
    // `0012_mt5_connector.sql:242-243` added the column and nothing was filling it.
    expect(accountRow(account(), NOW)?.["margin_level"]).toBe(3967.58);
    expect(accountRow(account({ marginLevel: null }), NOW)?.["margin_level"]).toBeNull();
  });

  test("a snapshot with no login cannot be stored under a fabricated id", () => {
    expect(accountRow(account({ login: null }), NOW)).toBeNull();
  });
});
