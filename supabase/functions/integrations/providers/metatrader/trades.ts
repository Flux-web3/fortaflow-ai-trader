/**
 * Pairing MetaTrader's deals into closed round turns.
 *
 * This module is salvage. The algorithm below was written for the MetaApi-era broker
 * integration and lived in `supabase/functions/broker/metaapi.ts`, which is being
 * deleted along with the rest of that layer. What is worth keeping is not the code —
 * it is short — but the three or four facts about MetaTrader deal histories that the
 * code encodes and that cost real debugging to learn. Deleting the file would have
 * deleted those with it, so the pairing logic moves here, into the MetaTrader
 * provider's own directory, with its comments and its provenance intact.
 *
 * WHAT ACTUALLY CHANGED IN THE MOVE
 * Only the input field names. Deals no longer arrive as MetaApi's JSON; they arrive
 * from FortaFlow's own Python connector, whose wire shape is transcribed in
 * `payloads.ts` as `ConnectorDeal`. The rename is confined to `pairableDeals()`
 * below, so the pairing loop itself is textually the same code that ran in
 * production against MetaApi rather than a re-derivation of it. `toNumber` from
 * `broker/shared.ts` became `num` from `./scalars.ts`, which is the same function
 * with a better name. Nothing else about the algorithm was touched.
 *
 * STATUS — NOTHING CALLS THIS YET
 * Stated plainly because the alternative is a reader assuming otherwise: no code in
 * `integrations/` calls `toTrades`. The canonical model in `core/types.ts` has
 * `Order`, `Execution` and `Position` rows, and no closed-round-turn row type for
 * this function to produce. Round turns are reconstructed downstream from
 * executions, which is the right place for a rule that has to hold for every
 * provider rather than only for MetaTrader. This file is therefore preserved
 * knowledge with a working implementation attached, waiting for either a round-turn
 * row type or a downstream reconstructor that wants to borrow the rules. It is
 * type-checked on every `npm run check:edge`, so it cannot quietly rot.
 *
 * THREE BEHAVIOURS THAT LOOK LIKE BUGS AND ARE NOT
 * First, this function never sorts its input, and it still pairs correctly on an
 * unordered array, because it is two passes over the same array: the first collects
 * every entry deal into a map keyed by position, the second emits a row per closing
 * deal and looks its entry up. A closing deal appearing before its entry in the
 * array is found anyway. Adding a sort would be harmless and pointless.
 *
 * Second, on a position that was scaled into, the *first* `DEAL_ENTRY_IN` in array
 * order wins — `!entries.has(...)` makes the map first-write-only. So `entryPrice` is
 * the first fill's price, not a volume-weighted average of the fills, and `volume` is
 * the closing deal's volume rather than the position's. For a single-fill position,
 * far and away the common case, those are the same number. For a scaled-in position
 * they are not, and anything computing an average entry has to do it from executions.
 *
 * Third, `DEAL_ENTRY_INOUT` — a position reversed in a single deal, which happens on
 * netting accounts — is dropped entirely. It is not `DEAL_ENTRY_IN`, so the first
 * pass ignores it, and it is neither `DEAL_ENTRY_OUT` nor `DEAL_ENTRY_OUT_BY`, so the
 * second pass skips it. The close it performs and the open it performs both vanish.
 * That is a known gap rather than a decision: the row would need splitting into two
 * round turns, and no consumer has needed it badly enough to specify how.
 *
 * ONE MORE HONEST LIMIT
 * When the entry deal is missing — a position opened before the requested window and
 * closed inside it — the entry side's commission and swap are silently omitted,
 * because there is nothing to add. Direction still comes out right (see `toTrades`),
 * but the round turn under-reports its own costs, and it does so without saying so.
 * Any report that sums costs over a window has to expect that on its oldest rows.
 */

import type { ConnectorDeal } from "./payloads.ts";
import { num } from "./scalars.ts";

/**
 * One realised round turn, in this app's terms rather than the provider's.
 *
 * This is `NormalisedTrade` from `supabase/functions/broker/shared.ts:10-39`, copied
 * field for field rather than imported. The copy is deliberate and is the reason this
 * file survives at all: `broker/` is a different layer, it is being deleted, and an
 * import across that boundary would have made this module die with it. A fourteen-field
 * interface is a cheap price for that independence. The field comments come across with
 * it, because the one on `direction` is the whole reason `toTrades` is written the way
 * it is.
 */
export interface ClosedTrade {
  /** The provider's id for the closing deal. Unique per connection. */
  externalId: string;
  positionId: string;
  symbol: string;
  /**
   * The direction of the *position*, not of the closing deal. Closing a long is a
   * sell, and recording that as a short would invert every long trade in the
   * history. null for deposits, withdrawals and credit adjustments, which arrive
   * in the same feed and have no side.
   */
  direction: "long" | "short" | null;
  volume: number;
  entryPrice: number | null;
  exitPrice: number | null;
  openedAt: string | null;
  closedAt: string;
  profit: number;
  commission: number;
  swap: number;
  comment: string;
  raw: unknown;
}

/**
 * The salvaged MetaApi `Deal`, kept as this algorithm's internal shape.
 *
 * This is the interface from `supabase/functions/broker/metaapi.ts:271-285`, renamed
 * and otherwise structurally identical — every field still optional, every field still
 * spelled the way MetaApi spelled it. `payloads.ts`'s `ConnectorDeal` supersedes it as
 * the wire type and is what real callers hold; this one survives purely so that the
 * pairing loop underneath is unchanged text.
 *
 * The point of keeping both is that the field-name translation then happens in exactly
 * one visible place — `pairableDeals()` — instead of being smeared through the pairing
 * loop as a dozen renamed property accesses, where a single missed rename would be a
 * silent behaviour change in the one piece of logic this file exists to preserve.
 */
export interface PairableDeal {
  id?: string;
  positionId?: string;
  orderId?: string;
  symbol?: string;
  type?: string;
  entryType?: string;
  price?: number;
  volume?: number;
  profit?: number;
  commission?: number;
  swap?: number;
  time?: string;
  comment?: string;
}

/**
 * Connector deals in the shape the salvaged pairing algorithm expects.
 *
 * The only genuinely new code in this file, and the only place the MetaApi-to-connector
 * rename lives. Most fields are a straight copy under a different name. Two are worth
 * reading twice.
 *
 * `entryType` is the important one. The connector calls the field `entry`; MetaApi
 * called it `entryType`; the values are the same `DEAL_ENTRY_*` names from MetaQuotes
 * in both, because both are ultimately reporting `DEAL_ENTRY` off an MQL5 deal. Get
 * this rename wrong and the algorithm finds no entries and no closes, returns nothing
 * but balance rows, and looks for all the world like an account with no trading history.
 *
 * `time` prefers `timeMsc` and falls back to `time`, and the millisecond precision is
 * load-bearing rather than cosmetic: two deals on one position can share a second, and
 * the pairing's "first `DEAL_ENTRY_IN` wins" rule is decided by array order, which the
 * caller will usually have derived from a sort on this field. The fallback is a
 * truthiness check, not `??`, so a `timeMsc` present but empty defers to `time` instead
 * of producing a deal the pairing loop then discards for having no timestamp.
 *
 * `null` becomes absent rather than being passed through, because the target interface
 * is optional-undefined and this repo compiles with `exactOptionalPropertyTypes: true`;
 * hence the conditional spreads.
 *
 * `fee` is deliberately absent. MT5 books `DEAL_FEE` separately from `commission` and
 * MetaApi had no equivalent field, so it is genuinely new information — but folding it
 * into `commission` here would change what the salvaged algorithm's `commission` figure
 * means. That figure means "what MetaApi called commission", and quietly redefining it
 * inside a verbatim salvage would leave preserved logic computing something its own
 * comments no longer describe. `map/deals.ts` is where `fee` is accounted for, on the
 * `Execution` rows that the canonical model actually stores.
 */
export function pairableDeals(deals: readonly ConnectorDeal[]): PairableDeal[] {
  return deals.map((deal) => {
    const time = deal.timeMsc || deal.time;
    return {
      id: deal.ticket,
      symbol: deal.symbol,
      comment: deal.comment,
      ...(deal.positionId !== null ? { positionId: deal.positionId } : {}),
      ...(deal.order !== null ? { orderId: deal.order } : {}),
      ...(deal.type !== null ? { type: deal.type } : {}),
      ...(deal.entry !== null ? { entryType: deal.entry } : {}),
      ...(deal.price !== null ? { price: deal.price } : {}),
      ...(deal.volume !== null ? { volume: deal.volume } : {}),
      ...(deal.profit !== null ? { profit: deal.profit } : {}),
      ...(deal.commission !== null ? { commission: deal.commission } : {}),
      ...(deal.swap !== null ? { swap: deal.swap } : {}),
      ...(time ? { time } : {}),
    };
  });
}

export const isBalanceDeal = (deal: PairableDeal) =>
  Boolean(deal.type && !["DEAL_TYPE_BUY", "DEAL_TYPE_SELL"].includes(deal.type));

/**
 * Pairs entry deals with exit deals into one row per closed position.
 *
 * The direction is taken from the entry deal, because the closing deal always
 * carries the opposite side — a long is closed by a sell — and reading the side
 * off the closing deal would invert every trade in the history. When the entry
 * deal falls outside the requested window (a position opened months ago and
 * closed yesterday) the closing side is inverted instead, which is the same
 * answer by a longer route.
 *
 * Salvaged from `broker/metaapi.ts:341-406`. The body is that function unchanged,
 * except that `toNumber` from `broker/shared.ts:102-107` is now `num` from
 * `./scalars.ts` — the same coercion under a better name and with a longer rationale,
 * noted here so the substitution stays traceable to the original.
 */
export function toTrades(deals: PairableDeal[]): ClosedTrade[] {
  const entries = new Map<string, PairableDeal>();
  for (const deal of deals) {
    if (isBalanceDeal(deal) || !deal.positionId) continue;
    if (deal.entryType === "DEAL_ENTRY_IN" && !entries.has(deal.positionId)) {
      entries.set(deal.positionId, deal);
    }
  }

  const trades: ClosedTrade[] = [];
  for (const deal of deals) {
    if (!deal.id || !deal.time) continue;

    if (isBalanceDeal(deal)) {
      // Deposits, withdrawals, credit and corrections. Kept so the balance on the
      // card reconciles against the trades below it rather than mysteriously
      // disagreeing with them.
      trades.push({
        externalId: deal.id,
        positionId: "",
        symbol: "",
        direction: null,
        volume: 0,
        entryPrice: null,
        exitPrice: null,
        openedAt: null,
        closedAt: deal.time,
        profit: num(deal.profit) ?? 0,
        commission: num(deal.commission) ?? 0,
        swap: num(deal.swap) ?? 0,
        comment: deal.comment ?? deal.type ?? "",
        raw: deal,
      });
      continue;
    }

    const closing = deal.entryType === "DEAL_ENTRY_OUT" || deal.entryType === "DEAL_ENTRY_OUT_BY";
    if (!closing) continue;

    const entry = deal.positionId ? entries.get(deal.positionId) : undefined;
    const side =
      entry?.type ?? (deal.type === "DEAL_TYPE_BUY" ? "DEAL_TYPE_SELL" : "DEAL_TYPE_BUY");

    trades.push({
      externalId: deal.id,
      positionId: deal.positionId ?? "",
      symbol: deal.symbol ?? "",
      direction: side === "DEAL_TYPE_BUY" ? "long" : "short",
      volume: num(deal.volume) ?? 0,
      entryPrice: entry ? num(entry.price) : null,
      exitPrice: num(deal.price),
      openedAt: entry?.time ?? null,
      closedAt: deal.time,
      profit: num(deal.profit) ?? 0,
      // Both costs are the closing deal's own. MT books half the commission on the
      // way in on some brokers, so the entry deal's share is added when we have it.
      commission: (num(deal.commission) ?? 0) + (entry ? (num(entry.commission) ?? 0) : 0),
      swap: (num(deal.swap) ?? 0) + (entry ? (num(entry.swap) ?? 0) : 0),
      comment: deal.comment ?? "",
      raw: entry ? { close: deal, open: entry } : deal,
    });
  }

  return trades;
}
