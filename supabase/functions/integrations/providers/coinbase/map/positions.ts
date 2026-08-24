/**
 * Coinbase derivatives positions to `Position`.
 *
 * WHAT THIS COVERS, AND WHAT IT DOES NOT
 * `GET /portfolios/{uuid}` returns two derivative arrays: `perp_positions` (Coinbase
 * International perpetuals) and `futures_positions` (the US CFM-regulated dated contracts).
 * They are similar enough to share a mapper and different enough that every read here is
 * defensive — a field present in one array is routinely absent from the other.
 *
 * Spot holdings are *not* positions. A trader holding BTC on the spot side has a balance,
 * not a long position with an entry price and a liquidation level, and reporting one as the
 * other would put a fabricated liquidation price in front of someone who cannot be
 * liquidated. Spot goes to `map/balances.ts`.
 *
 * SIDE AND SIGN
 * Coinbase reports both an explicit side and a signed `net_size`, and they can disagree in
 * the direction of the sign — some responses carry a positive size on a short with the
 * direction only in `side`. `side` is therefore authoritative, with the sign of `net_size`
 * used only as a fallback when no side is given, and `quantity` is always the magnitude
 * because `Position.quantity` is specified as never negative.
 */

import type { MarginMode, Position, PositionSide } from "../../../core/types.ts";
import type { DerivativePosition } from "../payloads.ts";
import { amount, magnitude, num, text } from "../scalars.ts";
import { parseProductId } from "../symbols.ts";

/**
 * Long or short.
 *
 * Coinbase spells it `FUTURES_POSITION_SIDE_LONG`, `LONG`, `long`, and on the perp array
 * sometimes only as the sign of `net_size`. All four are handled: the string is searched for
 * the direction rather than matched exactly, which survives the enum prefix without needing
 * a case per product line.
 */
function sideOf(position: DerivativePosition): PositionSide {
  const raw = `${text(position.side)} ${text(position.position_side)}`.toUpperCase();
  if (raw.includes("SHORT")) return "short";
  if (raw.includes("LONG")) return "long";
  // No side reported: fall back to the sign of the size. A negative net size is a short
  // everywhere this convention appears.
  return (num(position.net_size) ?? 0) < 0 ? "short" : "long";
}

/** Cross or isolated, `"unknown"` where Coinbase omits the field — which it often does. */
function marginModeOf(position: DerivativePosition): MarginMode {
  const raw = text(position.margin_type).toUpperCase();
  if (raw.includes("CROSS")) return "cross";
  if (raw.includes("ISOLATED")) return "isolated";
  return "unknown";
}

/**
 * Size held.
 *
 * `net_size` is in base units; `number_of_contracts` is in contracts and is what the dated
 * futures array reports. Whichever is present is used, preferring `net_size` because it is
 * the one both arrays share. Contract multipliers are deliberately not applied — the
 * instrument's `contractSize` from `map/instruments.ts` carries that, and multiplying here
 * would apply it twice.
 */
function quantityOf(position: DerivativePosition): number {
  const netSize = magnitude(position.net_size);
  if (netSize > 0) return netSize;
  return magnitude(position.number_of_contracts);
}

/**
 * One derivatives position.
 *
 * `externalId` is null: Coinbase issues no position id. `dedupeKey()` in `core/normalise.ts`
 * handles that case by keying on symbol and side, which is correct here because Coinbase's
 * derivatives are one-way — a product has at most one long or one short, never both.
 */
export function toPosition(position: DerivativePosition): Position | null {
  const productId = text(position.product_id);
  // Without a product there is no market, no dedupe key and nothing a trader could act on.
  // Dropped rather than thrown: one unreadable position should not fail a whole sync, and
  // the array it came from is preserved in the snapshot's `raw` either way.
  if (!productId) return null;

  const parts = parseProductId(productId);

  return {
    providerSymbol: productId,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
    externalId: null,
    side: sideOf(position),
    quantity: quantityOf(position),
    // `entry_vwap` is the volume-weighted average the position was built at, which is the
    // figure a trader means by "my entry". `entry_price` is the fallback for the array that
    // reports only that.
    entryPrice: amount(position.entry_vwap) ?? amount(position.entry_price),
    markPrice: amount(position.mark_price),
    liquidationPrice: amount(position.liquidation_price),
    unrealisedPnl: amount(position.unrealized_pnl),
    // Coinbase reports no per-position realised figure in the breakdown; the fills are the
    // source for that and deriving it here would duplicate work `map/fills.ts` feeds.
    realisedPnl: null,
    leverage: num(position.leverage),
    marginMode: marginModeOf(position),
    // No per-position margin figure in this response. See the note in `map/balances.ts`
    // about not inventing margin numbers.
    margin: null,
    // Coinbase reports neither an open time nor an update time for a position. `expiry` is
    // the contract's expiry, not a position timestamp, and using it here would be wrong.
    openedAt: null,
    updatedAt: null,
    raw: position,
  };
}

/**
 * Both derivative arrays as positions, unidentifiable rows dropped.
 *
 * Zero-size rows are dropped too: Coinbase keeps a closed position in the breakdown with a
 * net size of zero for the rest of the session, and syncing those gives a trader a list of
 * flat positions they no longer hold.
 */
export function toPositions(
  perp: DerivativePosition[] | undefined,
  futures: DerivativePosition[] | undefined,
): Position[] {
  const positions: Position[] = [];
  for (const source of [perp ?? [], futures ?? []]) {
    for (const entry of source) {
      const mapped = toPosition(entry);
      if (mapped && mapped.quantity > 0) positions.push(mapped);
    }
  }
  return positions;
}
