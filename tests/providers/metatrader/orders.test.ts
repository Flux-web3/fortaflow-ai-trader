/**
 * Orders — the field that means three things, the subtraction that is load-bearing, and the
 * two enums that arrive as bare integers.
 *
 * `ORDER_PRICE_OPEN` is documented as the "price specified in the order", which is the market
 * price for a market order, the limit price for a limit order and the trigger price for a stop
 * order. FortaFlow has three separate columns for those three meanings, so the price-leg tests
 * below are the ones that stop a stop order being reported to the trader as a resting bid at
 * the trigger price.
 *
 * `volumeCurrent` is what is *left*, not what filled. Reading it as the fill inverts the answer
 * on every row, so `filledQuantity` gets its own describe block.
 *
 * `typeTime` and `typeFilling` arrive as the raw MQL5 integers rather than as constant names,
 * because they are the two enum fields outside the connector's five widening tables. Every case
 * below therefore passes a number, and the numbers are the ones `map/orders.ts` transcribes —
 * including 2, which it refuses to widen because the two published readings of
 * `ENUM_ORDER_TYPE_FILLING` disagree about what it means.
 */

import { describe, expect, test } from "bun:test";

import { order } from "./fixtures.ts";
import type { ConnectorOrder } from "../../../supabase/functions/integrations/providers/metatrader/payloads.ts";
import {
  isWorkingState,
  mapOrder,
  mapOrders,
  sideOf,
} from "../../../supabase/functions/integrations/providers/metatrader/map/orders.ts";

/**
 * The two integer enums, named rather than spelled as bare numbers at each call site: a case
 * that reads `typeTime: 3` says nothing, and `TIME_SPECIFIED_DAY` says which branch it means.
 *
 * Declared here rather than imported, deliberately. `map/orders.ts` does not export its table,
 * and a test that read the mapper's own constants would agree with a renumbering of them
 * instead of failing on it — which is the entire failure this file exists to catch.
 */
const TIME_GTC = 0;
const TIME_DAY = 1;
const TIME_SPECIFIED = 2;
const TIME_SPECIFIED_DAY = 3;
const FILLING_FOK = 0;
const FILLING_IOC = 1;
/** RETURN under one reading of `ENUM_ORDER_TYPE_FILLING`, BOC under the other. */
const FILLING_CONTESTED = 2;
/** Unambiguous: 3 exists only in the numbering where BOC took 2, so RETURN is 3. */
const FILLING_RETURN = 3;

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
    const mapped = mapOrder(order({ type }));
    expect(mapped.type).toBe(expectedType);
    expect(mapped.side).toBe(expectedSide);
  });

  test("ORDER_TYPE_CLOSE_BY is type other, because a close-by has no side", () => {
    // It closes a long against a short and reduces both, so neither buy nor sell is
    // true of it. `Side` is not nullable, so `type: "other"` is the flag that says the
    // side is arbitrary and a consumer that needs to know reads `raw.type`.
    expect(mapOrder(order({ type: "ORDER_TYPE_CLOSE_BY" })).type).toBe("other");
  });

  test("a type MetaQuotes has added since is other rather than dropped", () => {
    // No cast needed any more: `ConnectorOrder.type` is the constant name verbatim, typed
    // `string | null`, because the connector forwards whatever the terminal named rather
    // than narrowing to the nine types this build knows about.
    expect(mapOrder(order({ type: "ORDER_TYPE_FUTURE_THING" })).type).toBe("other");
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
    expect(mapOrder(order({ state })).status).toBe(expected);
  });

  test.each([
    "ORDER_STATE_REQUEST_ADD",
    "ORDER_STATE_REQUEST_MODIFY",
    "ORDER_STATE_REQUEST_CANCEL",
  ] as const)("%s is pending, because the server has not answered yet", (state) => {
    expect(mapOrder(order({ state })).status).toBe("pending");
  });

  test("a state this adapter does not know is unknown, not open", () => {
    // Guessing `open` on an unrecognised state would show the trader a working order
    // that may already be dead.
    expect(mapOrder(order({ state: "ORDER_STATE_SOMETHING" })).status).toBe("unknown");
    // `null` is how a missing state reaches a mapper: the connector writes the key on every
    // row, and `asConnectorOrder` turns anything that is not a non-empty string into null.
    // Deleting the key instead would test a shape the guards cannot emit.
    expect(mapOrder(order({ state: null })).status).toBe("unknown");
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

describe("priceOpen sorted into the three columns it can mean", () => {
  test("a market order's priceOpen is the price it executed at", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY", state: "ORDER_STATE_FILLED", priceOpen: 1.05235 }),
    );
    expect(mapped.averagePrice).toBe(1.05235);
    // A market order has no limit price by definition.
    expect(mapped.price).toBeNull();
    expect(mapped.stopPrice).toBeNull();
  });

  test("a limit order's averagePrice stays null even once it has filled", () => {
    // `priceOpen` on a filled limit order is still the *requested* limit; MetaTrader
    // computes no VWAP on the order. Copying it into averagePrice would report a
    // slipped fill as a perfect one.
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_LIMIT", state: "ORDER_STATE_FILLED", priceOpen: 1.05235 }),
    );
    expect(mapped.price).toBe(1.05235);
    expect(mapped.averagePrice).toBeNull();
    expect(mapped.stopPrice).toBeNull();
  });

  test("a stop order's priceOpen is the trigger, not a limit", () => {
    const mapped = mapOrder(order({ type: "ORDER_TYPE_SELL_STOP", priceOpen: 1.04 }));
    expect(mapped.stopPrice).toBe(1.04);
    expect(mapped.price).toBeNull();
    expect(mapped.averagePrice).toBeNull();
  });

  test("a stop-limit splits into a trigger and the limit it then places", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_STOP_LIMIT", priceOpen: 1.06, priceStoplimit: 1.0605 }),
    );
    expect(mapped.stopPrice).toBe(1.06);
    expect(mapped.price).toBe(1.0605);
    expect(mapped.averagePrice).toBeNull();
  });

  test("an unset price is null rather than zero", () => {
    // Two separate coercions guard this column and only one of them is here. MetaTrader
    // spells an unset *level* as `0.0` and `asConnectorOrder`'s `level()` turns that into
    // null before a mapper sees it. What the mapper still refuses on its own is a value
    // that is not a number at all — `Number("") === 0` — which is what a backfill or a
    // re-serialised `provider_orders` row can hand it without passing the guard first.
    // Reported verbatim, that zero is a limit order at the bottom of the price scale.
    const mapped = mapOrder(order({ type: "ORDER_TYPE_BUY_LIMIT", priceOpen: "" as never }));
    expect(mapped.price).toBeNull();
  });
});

describe("filledQuantity is a subtraction, not a read", () => {
  test("is volumeInitial minus volumeCurrent, because MetaTrader reports what is left", () => {
    // Reading `volumeCurrent` as the fill would report an untouched order as fully
    // filled and a filled one as untouched.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_PARTIAL", volumeInitial: 1, volumeCurrent: 0.4 }),
    );
    expect(mapped.quantity).toBe(1);
    expect(mapped.filledQuantity).toBeCloseTo(0.6, 10);
  });

  test("an untouched order has filled nothing", () => {
    const mapped = mapOrder(order({ volumeInitial: 0.01, volumeCurrent: 0.01 }));
    expect(mapped.filledQuantity).toBe(0);
  });

  test("clamps to zero when a bridge reports more remaining than was ordered", () => {
    // A broker bridge occasionally does this on a rejected order, and a negative filled
    // quantity is a number no consumer downstream is prepared for.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_REJECTED", volumeInitial: 0.5, volumeCurrent: 2 }),
    );
    expect(mapped.filledQuantity).toBe(0);
  });

  test("never reports more filled, or less, than the order could have filled", () => {
    // The other half of the clamp. `volumeCurrent` is taken as a magnitude first, so a
    // negative one lands at the bottom of the range rather than above the top.
    for (const volumeCurrent of [-5, 0, 0.25, 0.5, 2]) {
      const mapped = mapOrder(order({ volumeInitial: 0.5, volumeCurrent }));
      expect(mapped.filledQuantity).toBeGreaterThanOrEqual(0);
      expect(mapped.filledQuantity).toBeLessThanOrEqual(0.5);
    }
  });

  test("an absent volumeCurrent on a filled order means it filled completely", () => {
    // The fallback outlived the MT4 payload it was written for. A `provider_orders` row a
    // backfill wrote, or a terminal that answered without the field, both arrive here as
    // null — and a missing field is a missing field whatever omitted it — so the state is
    // the only thing left to read.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_FILLED", volumeInitial: 0.1, volumeCurrent: null }),
    );
    expect(mapped.filledQuantity).toBe(0.1);
  });

  test("an absent volumeCurrent on a cancelled order means it filled nothing", () => {
    // Treating absent as zero remaining would report every cancelled pending order as
    // fully filled.
    const mapped = mapOrder(
      order({ state: "ORDER_STATE_CANCELED", volumeInitial: 0.1, volumeCurrent: null }),
    );
    expect(mapped.filledQuantity).toBe(0);
  });
});

describe("timeInForce reads whichever of two unrelated fields applies", () => {
  const market = (typeFilling: number | null) =>
    mapOrder(order({ type: "ORDER_TYPE_BUY", typeFilling })).timeInForce;
  const pending = (typeTime: number | null) =>
    mapOrder(order({ type: "ORDER_TYPE_BUY_LIMIT", typeTime })).timeInForce;

  test("a market order's filling mode decides", () => {
    expect(market(FILLING_FOK)).toBe("FOK");
    expect(market(FILLING_IOC)).toBe("IOC");
    // RETURN leaves the remainder resting as a pending order, which is GTC.
    expect(market(FILLING_RETURN)).toBe("GTC");
    // And this is why RETURN is asserted at 3 and not at 2: 2 is RETURN under one reading of
    // the enum and book-or-cancel under the other, and those mean opposite things. The mapper
    // refuses to pick, so this is not a gap in the table above — it is the table's edge, and
    // pinning it here is what stops somebody closing the "gap" with a guess.
    expect(market(FILLING_CONTESTED)).toBe("unknown");
  });

  test("a market order with no filling mode is unknown rather than a guessed GTC", () => {
    // Defaulting to GTC would tell the trader their market order rested on the book, which
    // is the opposite of true. Both flavours of "no usable value" have to land on unknown:
    // null, which is what the guard writes when the terminal sent nothing readable, and an
    // integer outside the enum, which is what a build MetaQuotes renumbers would send.
    expect(market(null)).toBe("unknown");
    expect(market(97)).toBe("unknown");
  });

  test("a pending order's expiration type decides", () => {
    expect(pending(TIME_GTC)).toBe("GTC");
    // FortaFlow's union has no DAY. A day order is a good-till-date order whose date is
    // today, so the loss is the date and not the semantics; `raw` keeps it.
    expect(pending(TIME_DAY)).toBe("GTD");
    expect(pending(TIME_SPECIFIED)).toBe("GTD");
    expect(pending(TIME_SPECIFIED_DAY)).toBe("GTD");
    expect(pending(null)).toBe("unknown");
  });

  test("a market order does not read typeTime", () => {
    // Reading one field for the other is wrong in both directions: a market order has
    // no expiration and a pending order has no filling mode. Both fields are set here, so
    // only the mapper's choice between them can produce the answer.
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY", typeTime: TIME_GTC, typeFilling: null }),
    );
    expect(mapped.timeInForce).toBe("unknown");
  });

  test("a pending order does not read typeFilling", () => {
    const mapped = mapOrder(
      order({ type: "ORDER_TYPE_BUY_LIMIT", typeFilling: FILLING_FOK, typeTime: null }),
    );
    expect(mapped.timeInForce).toBe("unknown");
  });
});

describe("the flags MetaTrader does not have", () => {
  const mapped = mapOrder(order());

  test("reduceOnly and postOnly are null, not false", () => {
    // Null means "the provider does not expose the flag". `ORDER_FILLING_BOC` is the closest
    // construct MetaTrader has and it is a filling mode rather than a flag — and it is the
    // one whose integer value this codebase refuses to guess at, so reading it here would
    // report post-only off the back of an unresolved enum.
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
  test("timestamps: placedAt from timeSetup, updatedAt from timeDone", () => {
    const working = mapOrder(order());
    // The millisecond field wins. The fixture's `timeSetup` is the same instant truncated to
    // the second, as the wire really sends it, so this asserts the preference and not just
    // the value: a basket of orders one EA tick placed shares the second but not the
    // millisecond, and ordering them by the truncated field loses the sequence.
    expect(working.placedAt).toBe("2020-04-21T07:39:18.904Z");
    // `timeDone` is history-only and absent while the order is still working. That absence
    // is not an error and is not inferred from anything else.
    expect(working.updatedAt).toBeNull();

    const done = mapOrder(order({ timeDone: "2020-04-22T09:00:00.000Z" }));
    expect(done.updatedAt).toBe("2020-04-22T09:00:00.000Z");
  });

  /**
   * WHY THIS COLUMN IS NULL ON EVERY METATRADER ORDER, AND WHY THAT IS A HOUSE RULE.
   *
   * `Order.clientOrderId` is specified in `core/types.ts:353` as "the id the client supplied
   * when placing it, when the provider echoes one back" — an *id*, one value to one order.
   * `ORDER_COMMENT` is not that. It is free text an Expert Advisor stamps identically on every
   * order it places, and that brokers write their own notes into as well: partial-fill splits,
   * "from #123456", stop-out markers. Many orders share one value, so filing it here would
   * claim a uniqueness it does not have. `ORDER_MAGIC` is worse — it names the EA, not the
   * order — which is the argument `map/orders.ts:93-105` makes where it hard-codes the null.
   *
   * The decisive precedent is `providers/kraken/map/orders.ts:261-265`, which refuses the
   * identical thing in so many words: Kraken's `userref` is "*not* used as `clientOrderId` even
   * though it is client-supplied — it is a group tag and several orders can share one value, so
   * filing it as an order id would claim a uniqueness it does not have. It stays in `raw`."
   * MetaTrader's comment is the same shape of value and gets the same treatment.
   *
   * Nothing is lost, and the second half of this test is what says so: `map/orders.ts:136` sets
   * `raw: order`, so the comment and the magic both survive on the row for a
   * strategy-attribution feature to read as what they are. Reaching into `raw` is what makes
   * this a test of the decision rather than a test of a hard-coded null — and it is why the
   * next reader should not "fix" this back.
   */
  test("clientOrderId is null: the comment is a group tag, not an order id", () => {
    // Whitespace-only, and the answer is the same as for text: nothing is derived from either.
    expect(mapOrder(order({ comment: "   " })).clientOrderId).toBeNull();

    const tagged = order({ comment: "AS_AUDNZD_1", magic: 123456 });
    const mapped = mapOrder(tagged);
    // An EA tag that looks exactly like a client id does not become one.
    expect(mapped.clientOrderId).toBeNull();
    // And it is not discarded either. Both candidate fields are on `raw`, unaltered, where a
    // consumer can group by them as the strategy markers they are.
    expect((mapped.raw as ConnectorOrder).comment).toBe("AS_AUDNZD_1");
    expect((mapped.raw as ConnectorOrder).magic).toBe(123456);
  });

  test("quantity is the lot size as MetaTrader states it", () => {
    expect(mapOrder(order({ volumeInitial: 0.01 })).quantity).toBe(0.01);
  });

  test("the payload is preserved in raw", () => {
    const payload = order();
    expect(mapOrder(payload).raw).toBe(payload);
  });

  test("mapOrders maps a page in order", () => {
    // `externalId` comes from `ticket`, not from the row's own `externalId` field — that one
    // is the broker's exchange-side id and is empty on every retail account.
    const page = [order({ ticket: "1" }), order({ ticket: "2" })];
    expect(mapOrders(page).map((row) => row.externalId)).toEqual(["1", "2"]);
    expect(mapOrders([])).toEqual([]);
  });
});
