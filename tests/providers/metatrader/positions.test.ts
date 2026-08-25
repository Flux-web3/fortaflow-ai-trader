/**
 * Positions — the mapper, now that the fallback it used to sit beside is gone.
 *
 * WHAT WAS REMOVED FROM THIS FILE, AND WHY IT IS NOT COMING BACK YET
 * Every test here used to cover `shouldSynthesisePositions`, the gate on the MT4 fallback that
 * manufactured position rows out of open market orders. All three are deleted, because the code
 * under test is deleted: `map/positions.ts:7-18` drops `shouldSynthesisePositions`,
 * `positionsFromOpenOrders` and `openMarketSide` with the rest of the MetaApi/MT4 pull path.
 * Nothing can reach them — the connector is built on MetaQuotes' own `MetaTrader5` package,
 * which cannot attach to an MT4 terminal, and `metatrader4` is deliberately absent from
 * `MODULES` in `providers/index.ts` — so there is no wire path that produces an MT4 row at all.
 * A test over an unreachable fallback is worse than no test: it reports coverage of a behaviour
 * no input can trigger. `mapPositions` takes positions and never sees orders, which is the whole
 * point of the change. A read-only MQL4 EA connector is a later phase of the plan, and at that
 * point the synthesis behaviour and its tests come back together. This is a deliberate,
 * reported coverage reduction.
 *
 * WHAT REPLACES THEM
 * `mapPosition` and `mapPositions` had no coverage at all — synthesis was the whole file — so
 * deleting the above would have left the real mapper unpinned, which is not acceptable in a
 * financial mapper. Everything below is new and pins what the mapper actually does. The
 * `realisedPnl` test is the one to read first.
 *
 * ONE THING THAT IS NOT TESTED HERE BECAUSE IT DOES NOT EXIST
 * MetaTrader spells "no stop set" as `0.0`, and `scalars.ts:85` has `level()` to invert that.
 * `mapPosition` never calls it, and correctly: `Position` in `core/types.ts:453-476` has no
 * stop-loss or take-profit column, so `POSITION_SL` and `POSITION_TP` have nowhere to land and
 * survive only in `raw`. There is no `stopLoss: 0` for this mapper to get wrong. If those
 * columns are ever added to `Position`, they must go through `level()` and the zero-to-null
 * assertion belongs here — `map/orders.ts` is the file that already does it for order legs.
 */

import { describe, expect, test } from "bun:test";

import { position } from "./fixtures.ts";
import type { ConnectorPosition } from "../../../supabase/functions/integrations/providers/metatrader/payloads.ts";
import {
  mapPosition,
  mapPositions,
} from "../../../supabase/functions/integrations/providers/metatrader/map/positions.ts";

/** The account was read and reports a margin mode. See the margin-mode block for the other case. */
const hedging = { marginMode: 2 };

describe("the profit split a position row does not have", () => {
  test("realisedPnl is null, not zero", () => {
    // ================== THE HIGHEST-VALUE ASSERTION IN THIS FILE ==================
    // `positions_get()` publishes one profit field, `POSITION_PROFIT`, and it is the floating
    // result on the still-open volume. There is no realised counterpart, so this column is
    // absence and not zero — and the difference is not cosmetic. Zero is a real and common
    // value here, so a zero written for "the terminal did not say" is indistinguishable from
    // the fact, permanently: it sums into an account-level P&L that reports a trader holding
    // three lots as flat. `map/positions.ts:103-160` argues the whole decision, including what
    // reconstructing it from history deals would cost and why it is not done today.
    // =============================================================================
    expect(mapPosition(position({ profit: -28.97 }), hedging)?.realisedPnl).toBeNull();
    // Including on the row where a naive reader would most expect a zero: a position that is
    // exactly flat has realised nothing *and* has no realised figure, and only one of those two
    // statements is something the terminal told us.
    expect(mapPosition(position({ profit: 0 }), hedging)?.realisedPnl).toBeNull();
  });

  test("unrealisedPnl is POSITION_PROFIT verbatim, with swap left out of it", () => {
    // MQL5 documents `POSITION_PROFIT` as excluding swap and commission, which is what every
    // other provider in this codebase reports under this name. Folding the row's `swap` in
    // would make the column mean something different here than it does for Binance or Kraken.
    const mapped = mapPosition(position({ profit: -28.96846699999893, swap: -0.5 }), hedging);
    expect(mapped?.unrealisedPnl).toBe(-28.96846699999893);
  });

  test("a floating profit of exactly zero is kept as zero, not nulled", () => {
    // The mirror of the first test, and the reason `num()` and not `level()` reads this field:
    // a position worth exactly nothing right now is a fact the terminal reported.
    expect(mapPosition(position({ profit: 0 }), hedging)?.unrealisedPnl).toBe(0);
  });
});

describe("which way the position is facing", () => {
  test.each([
    ["POSITION_TYPE_BUY", "long"],
    ["POSITION_TYPE_SELL", "short"],
  ] as const)("%s is %s", (type, side) => {
    expect(mapPosition(position({ type }), hedging)?.side).toBe(side);
  });

  test("a type the terminal did not name drops the row rather than defaulting the side", () => {
    // `POSITION_TYPE` has exactly two members, so anything else means the value is not a
    // position type at all. `side` is not nullable and picking `"long"` for a short inverts the
    // trader's exposure — it flips the sign of every risk figure computed from the row while
    // looking entirely plausible. The drop is visible in the row count; a guess is visible
    // nowhere. Null is included because that is what the connector sends for an attribute it
    // could not widen.
    expect(mapPosition(position({ type: "POSITION_TYPE_SOMETHING_NEW" }), hedging)).toBeNull();
    expect(mapPosition(position({ type: null }), hedging)).toBeNull();
  });
});

describe("size, prices and identity", () => {
  test("quantity is the lot size as MetaTrader reports it, positive on both sides", () => {
    // FortaFlow stores size unsigned with the direction on `side`, so a short's size is not
    // negated here. A negative quantity on a short would double-count the direction wherever
    // exposure is summed.
    expect(mapPosition(position({ volume: 0.1 }), hedging)?.quantity).toBe(0.1);
    const short = mapPosition(position({ type: "POSITION_TYPE_SELL", volume: 2.5 }), hedging);
    expect(short?.side).toBe("short");
    expect(short?.quantity).toBe(2.5);
  });

  test("entryPrice and markPrice come from priceOpen and priceCurrent", () => {
    const mapped = mapPosition(position({ priceOpen: 1.05782, priceCurrent: 1.05299 }), hedging);
    expect(mapped?.entryPrice).toBe(1.05782);
    expect(mapped?.markPrice).toBe(1.05299);
  });

  test("externalId is the ticket, not the identifier and not the broker's externalId", () => {
    // Three id-shaped fields arrive on the row and only one is the key the upsert is idempotent
    // on. `identifier` is carried for a future reconciliation — it survives a partial close
    // where the ticket can move on a netting account — and the row's own `externalId` is the
    // broker's exchange-side id, empty on every retail account.
    const mapped = mapPosition(
      position({ ticket: "46648037", identifier: "11112222", externalId: "" }),
      hedging,
    );
    expect(mapped?.externalId).toBe("46648037");
  });

  test("the payload is preserved in raw, which is where sl, tp, swap and magic live", () => {
    // `Position` has no column for any of them, so `raw` is not a convenience here: it is the
    // only record that the trader had a stop at all. See the header note on `level()`.
    const payload = position({ sl: 0.99877, tp: null, swap: -0.5, magic: 1000 });
    const mapped = mapPosition(payload, hedging);
    expect(mapped?.raw).toBe(payload);
    expect((mapped?.raw as ConnectorPosition).sl).toBe(0.99877);
  });
});

describe("the timestamps, at the finer of the two resolutions", () => {
  test("openedAt prefers timeMsc over time", () => {
    // The fixture's `time` is the same instant truncated to the second, exactly as the wire
    // sends it, so this asserts the preference rather than just the value. Two positions opened
    // by one basket order share a second, and the sub-second ordering is the only thing that
    // distinguishes their sequence.
    const mapped = mapPosition(
      position({ time: "2020-04-17T04:30:03.000Z", timeMsc: "2020-04-17T04:30:03.223Z" }),
      hedging,
    );
    expect(mapped?.openedAt).toBe("2020-04-17T04:30:03.223Z");
  });

  test("openedAt falls back to time when timeMsc is absent", () => {
    // `null` and not a missing key: the connector writes every field in its spec, so this is
    // the shape a mapper actually receives for something the terminal had nothing for.
    const mapped = mapPosition(
      position({ time: "2020-04-17T04:30:03.000Z", timeMsc: null }),
      hedging,
    );
    expect(mapped?.openedAt).toBe("2020-04-17T04:30:03.000Z");
  });

  test("updatedAt prefers timeUpdateMsc and falls back to timeUpdate", () => {
    const both = mapPosition(
      position({
        timeUpdate: "2020-04-20T08:54:42.000Z",
        timeUpdateMsc: "2020-04-20T08:54:42.119Z",
      }),
      hedging,
    );
    expect(both?.updatedAt).toBe("2020-04-20T08:54:42.119Z");

    const coarse = mapPosition(
      position({ timeUpdate: "2020-04-20T08:54:42.000Z", timeUpdateMsc: null }),
      hedging,
    );
    expect(coarse?.updatedAt).toBe("2020-04-20T08:54:42.000Z");
  });

  test("a position the terminal timed at neither resolution reports null, not the epoch", () => {
    // `new Date(0)` would date the position to January 1970 and put it outside every window the
    // UI queries, which is the failure `isoOrNull` exists to avoid. Note the contrast with
    // `Order.placedAt`, which is non-nullable and therefore does floor to the epoch.
    const mapped = mapPosition(
      position({ time: null, timeMsc: null, timeUpdate: null, timeUpdateMsc: null }),
      hedging,
    );
    expect(mapped?.openedAt).toBeNull();
    expect(mapped?.updatedAt).toBeNull();
  });
});

describe("the four fields MetaTrader has no per-position answer for", () => {
  const mapped = mapPosition(position(), hedging);

  test("liquidationPrice, leverage and margin are all null", () => {
    // None of the three is a gap in the mapping; each is pooled at the account level. MT closes
    // positions out when account `marginLevel` falls through the stop-out threshold, so the
    // level at which any one position dies depends on every other position — a number here is a
    // fabrication a trader might size against. Leverage is one account-wide setting, and
    // `account_info().margin` is the total committed, so dividing it per position would be
    // arithmetic rather than data.
    expect(mapped?.liquidationPrice).toBeNull();
    expect(mapped?.leverage).toBeNull();
    expect(mapped?.margin).toBeNull();
  });

  test("marginMode is cross for every MT mode, and unknown only when the account was unread", () => {
    // All three MT modes charge margin against account equity and share it across every open
    // position, which is what `"cross"` means; MetaTrader has no isolated-margin concept, so
    // only presence is read and the enum's numbering is never consulted. `"unknown"` is
    // reserved for "the account block was unreadable" — not for a mode we failed to recognise.
    expect(mapped?.marginMode).toBe("cross");
    expect(mapPosition(position(), { marginMode: 0 })?.marginMode).toBe("cross");
    expect(mapPosition(position(), { marginMode: null })?.marginMode).toBe("unknown");
    expect(mapPosition(position(), {})?.marginMode).toBe("unknown");
  });
});

describe("mapPositions over a page", () => {
  test("maps every row and keeps the terminal's order", () => {
    // The order is the terminal's and is preserved rather than sorted, so a caller comparing
    // against `positions_get()` sees the same sequence.
    const page = [
      position({ ticket: "1" }),
      position({ ticket: "2", type: "POSITION_TYPE_SELL" }),
      position({ ticket: "3" }),
    ];
    const mapped = mapPositions(page, hedging);
    expect(mapped).toHaveLength(3);
    expect(mapped.map((row) => row.externalId)).toEqual(["1", "2", "3"]);
    expect(mapped.map((row) => row.side)).toEqual(["long", "short", "long"]);
  });

  test("an unmappable row is dropped and the rest of the page still maps", () => {
    // The count is where the drop is visible, and it is the only place — which is the trade the
    // mapper makes deliberately against inverting a side.
    const page = [position({ ticket: "1" }), position({ ticket: "2", type: null })];
    expect(mapPositions(page, hedging).map((row) => row.externalId)).toEqual(["1"]);
  });

  test("an empty collection maps to an empty array, and means the account is flat", () => {
    // MT5 has a real positions endpoint, so nothing is inferred from an empty answer. This is
    // the assertion that used to be the last line of `shouldSynthesisePositions`' third test,
    // and it is the part of it that was always about MT5: an empty list is a fact, not a gap
    // to be filled in from open orders.
    expect(mapPositions([], hedging)).toEqual([]);
  });
});
