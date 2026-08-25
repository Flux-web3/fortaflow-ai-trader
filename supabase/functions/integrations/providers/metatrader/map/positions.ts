/**
 * Positions — one profit field where there used to be three.
 *
 * On MT5 a position is a first-class object with its own ticket and its own open time, and
 * `positions_get()` returns exactly that. This file maps those rows and does nothing else.
 *
 * NO MT4 FALLBACK ANY MORE
 * The previous version of this file also exposed `positionsFromOpenOrders()`,
 * `openMarketSide()` and `shouldSynthesisePositions()`, which manufactured position rows out
 * of open market orders for the MT4 account whose positions collection came back empty. All
 * three are deleted, and the deletion matters more than the code did. The connector is built
 * on MetaQuotes' own `MetaTrader5` Python package, which cannot speak to an MT4 terminal at
 * all, so `metatrader4` is deliberately absent from `MODULES` in `providers/index.ts` and the
 * synthesis path had become unreachable. Unreachable is not the problem; *reachable by
 * accident* is. That code triggered on a payload shape — an empty positions list next to
 * non-empty orders — and an MT5 account with no open positions and two resting limit orders
 * has exactly that shape. Left in place it was one wrong call away from inventing open
 * exposure the trader does not have, out of orders that have not filled.
 *
 * WHY THERE IS ONE PROFIT FIELD AND WHAT THAT COSTS
 * MetaApi published three — `profit`, `unrealizedProfit`, `realizedProfit` — and this file's
 * header used to explain why they did not add up. `positions_get()` publishes one, `profit`,
 * and it is the unrealised figure on the still-open volume. There is no realised counterpart
 * on a position row, and the connector is explicit that this is absence and not zero:
 * "realised is absent, not zero and not a copy -- the terminal does not publish the split and
 * it can only be rebuilt from history deals grouped by positionId, server-side". The decision
 * about what to do with that is on `realisedPnl` below, at length, because it is the single
 * largest loss in moving off MetaApi and it should not be discoverable only by noticing a
 * column is always null.
 */

import type { MarginMode, Position } from "../../../core/types.ts";
import type { ConnectorPosition } from "../payloads.ts";
import { isoOrNull, magnitude, num } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";

export interface PositionMapContext {
  /**
   * `ACCOUNT_MARGIN_MODE` as the raw integer the connector forwarded, from the same batch's
   * account block. Null means the account was unreadable, not that the account nets.
   *
   * `platform` is gone from this context. It was here because the MetaApi position payload
   * was the one object with no platform field, so a mapper that wanted to branch by reading
   * the row could not — and every branch it fed was an MT4 branch. With those deleted there
   * is nothing left to select, and keeping the field would invite a future reader to add
   * something.
   */
  marginMode?: number | null;
}

/**
 * Every position that can be mapped without guessing, in the order the terminal listed them.
 *
 * A position whose `type` the connector could not widen is dropped rather than defaulted.
 * `POSITION_TYPE` has exactly two members, so a null here means the terminal reported a value
 * that is not a position type at all, and there is no safe default: `side` is not nullable on
 * `Position`, and picking `"long"` for a short inverts the trader's exposure. An inverted
 * position is worse than a missing one by a wide margin — it flips the sign of every risk
 * figure computed from it, and it looks entirely plausible while doing so. The drop is
 * visible in the row count; a guess would not be visible anywhere.
 */
export const mapPositions = (
  positions: readonly ConnectorPosition[],
  context: PositionMapContext,
): Position[] =>
  positions
    .map((position) => mapPosition(position, context))
    .filter((position): position is Position => position !== null);

export function mapPosition(
  position: ConnectorPosition,
  context: PositionMapContext,
): Position | null {
  const side = sideOf(position.type);
  if (side === null) return null;

  return {
    ...symbolRef(position.symbol),
    externalId: position.ticket,
    side,
    quantity: magnitude(position.volume),
    entryPrice: num(position.priceOpen),
    markPrice: num(position.priceCurrent),
    /**
     * Null on every MetaTrader account, and not for want of looking. MT has no per-position
     * liquidation price: margin is pooled and the broker closes positions out when
     * account-level `marginLevel` falls through the stop-out threshold, so the level at which
     * any one position dies depends on every other position. A number here would be a
     * fabrication a trader might size a position against.
     */
    liquidationPrice: null,
    /**
     * `POSITION_PROFIT`, which is the floating result on the open volume.
     *
     * MQL5 documents this as excluding swap and commission, which is what every other
     * provider in this codebase reports under this name, so the field lines up with the rest
     * of the schema without adjustment. `swap` is on the row and stays in `raw`; it is not
     * folded in, because folding it in would make this figure mean something different here
     * from what it means for Binance or Kraken.
     */
    unrealisedPnl: num(position.profit),
    /**
     * ================================================================
     * ALWAYS NULL. THE TERMINAL DOES NOT PUBLISH THIS AND IT IS NOT RECONSTRUCTED HERE.
     * ================================================================
     *
     * WHAT IS LOST. On a partially closed position, MT5 has already booked profit on the
     * closed part. `positions_get()` does not report it — the structure has one `profit`
     * field and it covers the open volume only — so FortaFlow does not know it. A position
     * opened at 1.0800, half closed at 1.0850 and still half open shows its floating result
     * on the remaining half and nothing at all about the fifty pips already banked. The
     * banked half is not missing from FortaFlow entirely: the closing deal is an `Execution`
     * row with its own `profit`, so the money is in the ledger and in every account-level
     * total. What is missing is the *attribution* of it to this open position, which is what
     * this column is for. A trader looking at one open row cannot see what it has already
     * made.
     *
     * WHY NOT ZERO. Zero is a real and common value — most positions have realised nothing —
     * so a zero placed here would be indistinguishable from the fact, permanently and
     * silently. This is the same failure the connector's own docstring names: "a guess here
     * would be indistinguishable from a fact downstream."
     *
     * WHY NOT A COPY OF `unrealisedPnl`. It would double-count in any total that adds the two
     * columns, and it would report profit as banked while the position that holds it is still
     * open and can still give it back.
     *
     * WHY NOT RECONSTRUCTED, WHICH WAS THE OTHER OPTION. It is reconstructible in principle:
     * group `DEAL_ENTRY_OUT` and `DEAL_ENTRY_OUT_BY` deals by `positionId` and sum `profit`.
     * `trades.ts` preserves the pairing logic that does exactly this. Two things make it the
     * wrong call today.
     *
     * The first is cost. The deals live in `provider_executions`, keyed by
     * `position_external_id`, and that column has no index — `0008_integrations.sql:576`
     * declares it as bare `text`, deliberately not a foreign key. So filling this column
     * means either one scan of the account's entire execution history on every sync, or one
     * scan per open position, to populate a nullable field. The repository port offers
     * equality filters only, by design (`repo/port.ts:51-60`), so there is no windowed read
     * to narrow it with. The history grows forever and the scan grows with it.
     *
     * The second is worse, and it would still apply if the index existed. A position's
     * closing deals only sum correctly if *all* of them are present, and they reach back to
     * whenever the position was opened — which can be years before any window this sync
     * covers, and before the trader ever paired the connector. A sum over some of them is
     * understated, and an understated realised figure looks exactly like a correct one. There
     * is a completeness test that makes this decidable rather than hopeful: the chain is
     * complete if and only if the position's own `DEAL_ENTRY_IN` deal is also present, since
     * that is the deal that opened it. Reconstruction is defensible *with* that test and not
     * without it.
     *
     * SO WHAT WOULD MAKE THIS A NUMBER, precisely: add
     * `create index on provider_executions (user_id, account_id, position_external_id)`,
     * read the deals for each open ticket, require the `DEAL_ENTRY_IN` deal before reporting
     * anything, and leave this null when it is absent. Nothing in that is speculative; it is
     * a migration and about thirty lines. It is not done here because a nullable analytics
     * column did not justify a schema change during a transport migration.
     *
     * Note for whoever picks this up: `descriptor.ts:222-225` tells the trader that FortaFlow
     * "stores the two components separately", which reads as a promise that this column holds
     * something. That sentence is accurate about executions and optimistic about this field.
     */
    realisedPnl: null,
    /**
     * Null: leverage is an account property in MetaTrader, on `account_info()`, and is the
     * same for every position. Copying it onto each row would imply a per-position setting
     * the trader could change.
     */
    leverage: null,
    marginMode: marginModeOf(context.marginMode),
    /**
     * Null: the position structure carries no margin figure. `account_info().margin` is the
     * total committed across all positions and dividing it by position count would be
     * arithmetic, not data.
     */
    margin: null,
    // Millisecond precision preferred over second precision wherever the terminal offers
    // both. Two positions opened by one basket order share a second, and the ordering
    // between them is the only thing that distinguishes their sequence.
    openedAt: isoOrNull(position.timeMsc ?? position.time),
    updatedAt: isoOrNull(position.timeUpdateMsc ?? position.timeUpdate),
    raw: position,
  };
}

/**
 * `POSITION_TYPE_BUY` / `POSITION_TYPE_SELL` as FortaFlow's side, or null.
 *
 * Null for anything else, including the connector's null. There is deliberately no default
 * branch — see the note on `mapPositions` for why an unmappable side drops the row.
 */
const sideOf = (type: string | null): "long" | "short" | null => {
  if (type === "POSITION_TYPE_BUY") return "long";
  if (type === "POSITION_TYPE_SELL") return "short";
  return null;
};

/**
 * MetaTrader's margin modes against FortaFlow's.
 *
 * All three MT modes are cross margin in FortaFlow's vocabulary: margin is charged against
 * account equity and shared by every open position, which is what `"cross"` means. MetaTrader
 * has no isolated-margin concept at all, so `"isolated"` is unreachable here and `"unknown"`
 * is reserved for the case where the account was not read — not for a mode we failed to
 * recognise.
 *
 * WHICH IS WHY THE RAW INTEGER IS SAFE HERE. `marginMode` is one of the six enum fields the
 * connector forwards unwidened, and this is the rare place where that costs nothing: every
 * value maps to the same answer, so only presence is read and the numbering is never
 * consulted. If MetaQuotes renumbered `ENUM_ACCOUNT_MARGIN_MODE` tomorrow this function would
 * still be correct. That is not true of the widening in `map/orders.ts`, which does depend on
 * the numbers, and the contrast is why that one carries a warning and this one does not.
 *
 * What the three MT modes actually distinguish is whether two opposing positions on one
 * symbol can coexist (`RETAIL_HEDGING`) or net off (`RETAIL_NETTING`). That is a different
 * axis from cross-versus-isolated and it is preserved in `raw` on the account snapshot,
 * because it changes how a history should be read: on a netting account a second buy adds to
 * one position, on a hedging account it opens a second.
 */
function marginModeOf(mode: number | null | undefined): MarginMode {
  if (mode === null || mode === undefined) return "unknown";
  return "cross";
}
