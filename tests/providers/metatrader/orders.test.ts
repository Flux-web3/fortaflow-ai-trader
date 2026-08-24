/**
 * Orders — the field that means three things, and the subtraction that is load-bearing.
 *
 * `openPrice` is documented as "market price for market orders, limit price for limit
 * orders, stop price for stop orders", and FortaFlow has three separate columns for
 * those three meanings. The price-leg tests below are the ones that stop a stop order
 * being reported to the trader as a resting bid at the trigger price.
 *
 * `currentVolume` is what is *left*, not what filled. Reading it as the fill inverts the
 * answer on every row, so `filledQuantity` gets its own describe block.
 */

import { describe, expect, test } from "bun:test";

import { mt4Order, order } from "./fixtures.ts";
import type { OrderMapContext } from "../../../supabase/functions/integrations/providers/metatrader/map/orders.ts";
import {
  isWorkingState,
  mapOrder,
  mapOrders,
  sideOf,
} from "../../../supabase/functions/integrations/providers/metatrader/map/orders.ts";

const mt5: OrderMapContext = { platform: "mt5" };
const mt4: OrderMapContext = { platform: "mt4" };

describe("MetaTrader's nine order types as a type and a side", () => {
  test.each([
    ["ORDER_TYPE_BUY", "market", "buy"],
    ["ORDER_TYPE_SELL", "market", "sell"],
    ["ORDER_TYPE_BUY_LIMIT", "limit", "buy"],
    ["ORDER_TYPE_SELL_LIMIT", "limit", "sell"],
    ["ORDER_TYPE_BUY_STOP", "stop", "buy"],
    ["ORDER_TYPE_SELL_STOP", "stop", "sell"],
    ["ORDER_TYPE_BUY_STOP_LIMIT", "stopLimit", "buy"],
    ["ORDER_TYPE_SELL_STOP_LIMIT", "stopLimit", "sell"],
  ] as const)("%s is a %s on the %s side", (type, expectedType, expectedSide) => {
    const mapped = mapOrder(order({ type }), mt5);
    expect(mapped.type).toBe(expectedType);
    expect(mapped.side).toBe(expectedSide);
  });

  test("ORDER_TYPE_CLOSE_BY is type other, because a close-by has no side", () => {
    // It closes a long against a short and reduces both, so neither buy nor sell is
    // true of it. `Side` is not nullable, so `type: "other"` is the flag that says the
    // side is arbitrary and a consumer that needs to know reads `raw.type`.
    expect(mapOrder(order({ type: "ORDER_TYPE_CLOSE_BY" }), mt5).type).toBe("other");
  });

  test("a type MetaApi has added since is other rather than dropped", () => {
    expect(mapOrder(order({ type: "ORDER_TYPE_FUTURE_THING" as never }), mt5).type).toBe("other");
  });

  test("sideOf answers for a caller that does not want the whole map", () => {
    expect(sideOf("ORDER_TYPE_SELL_STOP")).toBe("sell");
    expect(sideOf("ORDER_TYPE_BUY_LIMIT")).toBe("buy");
    expect(sideOf(undefined)).toBe("buy");
  });
});

describe("MetaTrader's ten order states as a status", () => {
  test.each([
    ["ORDER_STATE_STARTED", "pending"],
    ["ORDER_STATE_PLACED", "open"],
    ["ORDER_STATE_CANCELED", "cancelled"],
    ["ORDER_STATE_PARTIAL", "partiallyFilled"],
    ["ORDER_STATE_FILLED", "filled"],
    ["ORDER_STATE_REJECTED", "rejected"],
    ["ORDER_STATE_EXPIRED", "expired"],
  ] as const)("%s is %s", (state, expected) => {
    expect(mapOrder(order({ state }), mt5).status).toBe(expected);
  });

  test.each([
    "ORDER_STATE_REQUEST_ADD",
    "ORDER_STATE_REQUEST_MODIFY",
    "ORDER_STATE_REQUEST_CANCEL",
  ] as const)("%s is pending, because the server has not answered yet", (state) => {
    expect(mapOrder(order({ state }), mt5).status).toBe("pending");
  });

  test("a state this adapter does not know is unknown, not open", () => {
    // Guessing `open` on an unrecognised state would show the trader a working order
    // that may already be dead.
    expect(mapOrder(order({ state: "ORDER_STATE_SOMETHING" as never }), mt5).status).toBe(
      "unknown",
    );
    const { state: _dropped, ...stateless } = order();
    expect(mapOrder(stateless, mt5).status).toBe("unknown");
  });

  test("isWorkingState names the three states that mean still working", () => {
    expect(isWorkingState("ORDER_STATE_PLACED")).toBe(true);
    expect(isWorkingState("ORDER_STATE_STARTED")).toBe(true);
    expect(isWorkingState("ORDER_STATE_PARTIAL")).toBe(true);
    expect(isWorkingState("ORDER_STATE_FILLED")).toBe(false);
    expect(isWorkingState("ORDER_STATE_CANCELED")).toBe(false);
    expect(isWorkingState(undefined)).toBe(false);
  });
});

describe("openPrice sorted into the three columns it can mean", () => {
  test("a market order's openPrice is the price it executed at", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY", state: "ORDER_STATE_FILLED", openPrice: 1.05235 }),
      mt5,
    );
    expect(mapped.averagePrice).toBe(1.05235);
    // A market order has no limit price by definition.
    expect(mapped.price).toBeNull();
    expect(mapped.stopPrice).toBeNull();
  });

  test("a limit order's averagePrice stays null even once it has filled", () => {
    // `openPrice` on a filled limit order is still the *requested* limit; MetaTrader
    // computes no VWAP on the order. Copying it into averagePrice would report a
    // slipped fill as a perfect one.
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_LIMIT", state: "ORDER_STATE_FILLED", openPrice: 1.05235 }),
      mt5,
    );
    expect(mapped.price).toBe(1.05235);
    expect(mapped.averagePrice).toBeNull();
    expect(mapped.stopPrice).toBeNull();
  });

  test("a stop order's openPrice is the trigger, not a limit", () => {
    const mapped = mapOrder(order({ type: "ORDER_TYPE_SELL_STOP", openPrice: 1.04 }), mt5);
    expect(mapped.stopPrice).toBe(1.04);
    expect(mapped.price).toBeNull();
    expect(mapped.averagePrice).toBeNull();
  });

  test("a stop-limit splits into a trigger and the limit it then places", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_STOP_LIMIT", openPrice: 1.06, stopLimitPrice: 1.0605 }),
      mt5,
    );
    expect(mapped.stopPrice).toBe(1.06);
    expect(mapped.price).toBe(1.0605);
    expect(mapped.averagePrice).toBeNull();
  });

  test("an unset price is null rather than zero", () => {
    // MetaApi returns "" for an unset price at some brokers and `Number("")` is 0,
    // which would report a limit at the top of the scale as a limit at zero.
    const mapped = mapOrder(order({ type: "ORDER_TYPE_BUY_LIMIT", openPrice: "" as never }), mt5);
    expect(mapped.price).toBeNull();
  });
});

describe("filledQuantity is a subtraction, not a read", () => {
  test("is volume minus currentVolume, because MetaApi reports what is left", () => {
    // Reading `currentVolume` as the fill would report an untouched order as fully
    // filled and a filled one as untouched.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_PARTIAL", volume: 1, currentVolume: 0.4 }),
      mt5,
    );
    expect(mapped.quantity).toBe(1);
    expect(mapped.filledQuantity).toBeCloseTo(0.6, 10);
  });

  test("an untouched order has filled nothing", () => {
    const mapped = mapOrder(order({ volume: 0.01, currentVolume: 0.01 }), mt5);
    expect(mapped.filledQuantity).toBe(0);
  });

  test("clamps to zero when a bridge reports more remaining than was ordered", () => {
    // A G1 bridge occasionally does this on a rejected order, and a negative filled
    // quantity is a number no consumer downstream is prepared for.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_REJECTED", volume: 0.5, currentVolume: 2 }),
      mt5,
    );
    expect(mapped.filledQuantity).toBe(0);
  });

  test("never reports more filled, or less, than the order could have filled", () => {
    // The other half of the clamp. `currentVolume` is taken as a magnitude first, so a
    // negative one lands at the bottom of the range rather than above the top.
    for (const currentVolume of [-5, 0, 0.25, 0.5, 2]) {
      const mapped = mapOrder(order({ volume: 0.5, currentVolume }), mt5);
      expect(mapped.filledQuantity).toBeGreaterThanOrEqual(0);
      expect(mapped.filledQuantity).toBeLessThanOrEqual(0.5);
    }
  });

  test("an absent currentVolume on a filled order means it filled completely", () => {
    // MT4 history orders omit the field at several brokers, MetaApi's schema
    // notwithstanding, so the state decides.
    const mapped = mapOrder(mt4Order({ state: "ORDER_STATE_FILLED", volume: 0.1 }), mt4);
    expect(mapped.filledQuantity).toBe(0.1);
  });

  test("an absent currentVolume on a cancelled order means it filled nothing", () => {
    // Treating absent as zero remaining would report every cancelled MT4 pending order
    // as fully filled.
    const mapped = mapOrder(mt4Order({ state: "ORDER_STATE_CANCELED", volume: 0.1 }), mt4);
    expect(mapped.filledQuantity).toBe(0);
  });
});

describe("timeInForce reads whichever of two unrelated fields applies", () => {
  const market = (fillingMode?: string) =>
    mapOrder(order({ type: "ORDER_TYPE_BUY", fillingMode: fillingMode as never }), mt5)
      .timeInForce;
  const pending = (expirationType?: string) =>
    mapOrder(
      order({ type: "ORDER_TYPE_BUY_LIMIT", expirationType: expirationType as never }),
      mt5,
    ).timeInForce;

  test("a market order's filling mode decides", () => {
    expect(market("ORDER_FILLING_FOK")).toBe("FOK");
    expect(market("ORDER_FILLING_IOC")).toBe("IOC");
    // RETURN leaves the remainder resting as a pending order, which is GTC.
    expect(market("ORDER_FILLING_RETURN")).toBe("GTC");
  });

  test("an MT4 market order is unknown rather than a guessed GTC", () => {
    // MT4 has no filling-mode concept at all. Defaulting to GTC would tell the trader
    // their market order rested on the book, which is the opposite of true.
    expect(mapOrder(mt4Order({ type: "ORDER_TYPE_BUY" }), mt4).timeInForce).toBe("unknown");
    expect(market(undefined)).toBe("unknown");
  });

  test("a pending order's expiration type decides", () => {
    expect(pending("ORDER_TIME_GTC")).toBe("GTC");
    // FortaFlow's union has no DAY. A day order is a good-till-date order whose date is
    // today, so the loss is the date and not the semantics; `raw` keeps it.
    expect(pending("ORDER_TIME_DAY")).toBe("GTD");
    expect(pending("ORDER_TIME_SPECIFIED")).toBe("GTD");
    expect(pending("ORDER_TIME_SPECIFIED_DAY")).toBe("GTD");
    expect(pending(undefined)).toBe("unknown");
  });

  test("a market order does not read expirationType", () => {
    // Reading one field for the other is wrong in both directions: a market order has
    // no expiration and a pending order has no filling mode.
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY", expirationType: "ORDER_TIME_GTC" }),
      mt5,
    );
    expect(mapped.timeInForce).toBe("unknown");
  });

  test("a pending order does not read fillingMode", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_LIMIT", fillingMode: "ORDER_FILLING_FOK" }),
      mt5,
    );
    expect(mapped.timeInForce).toBe("unknown");
  });
});

describe("the flags MetaTrader does not have", () => {
  const mapped = mapOrder(order(), mt5);

  test("reduceOnly and postOnly are null, not false", () => {
    // Null means "the provider does not expose the flag". The specification's
    // `SYMBOL_FILLING_BOC` is a capability of the market, not a property of this order,
    // and reading it would report every order on an ECN symbol as post-only.
    expect(mapped.reduceOnly).toBeNull();
    expect(mapped.postOnly).toBeNull();
  });

  test("positionSide is null, because MetaTrader hedging is not dual-side mode", () => {
    // Every MT position is its own ticket with its own id. Deriving `long` from
    // `side: "buy"` would assert a bucket that does not exist.
    expect(mapped.positionSide).toBeNull();
  });
});

describe("the rest of an order row", () => {
  test("timestamps: placedAt from time, updatedAt from doneTime", () => {
    const working = mapOrder(order(), mt5);
    expect(working.placedAt).toBe("2020-04-21T07:39:18.904Z");
    // `doneTime` is history-only and absent while the order is still working. That
    // absence is not an error and is not inferred from anything else.
    expect(working.updatedAt).toBeNull();

    const done = mapOrder(order({ doneTime: "2020-04-22T09:00:00.000Z" }), mt5);
    expect(done.updatedAt).toBe("2020-04-22T09:00:00.000Z");
  });

  test("clientOrderId is null rather than an empty string", () => {
    expect(mapOrder(order({ clientId: "   " }), mt5).clientOrderId).toBeNull();
    expect(mapOrder(order({ clientId: "AS_AUDNZD_1" }), mt5).clientOrderId).toBe("AS_AUDNZD_1");
  });

  test("quantity is the lot size as MetaTrader states it", () => {
    expect(mapOrder(order({ volume: 0.01 }), mt5).quantity).toBe(0.01);
  });

  test("the payload is preserved in raw", () => {
    const payload = order();
    expect(mapOrder(payload, mt5).raw).toBe(payload);
  });

  test("mapOrders maps a page in order", () => {
    const page = [order({ id: "1" }), order({ id: "2" })];
    expect(mapOrders(page, mt5).map((row) => row.externalId)).toEqual(["1", "2"]);
    expect(mapOrders([], mt5)).toEqual([]);
  });
});
