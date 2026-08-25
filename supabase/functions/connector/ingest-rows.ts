/**
 * The three child row shapes: positions, orders and deals.
 *
 * Every mapper here returns null for a row it cannot store, and `ingest.ts` counts
 * what it accepted rather than what it was sent. Silently substituting a default for a
 * missing `side` or a missing ticket would put a trade in a trader's history that they
 * never made, so a row that cannot be mapped faithfully is dropped and the difference
 * between sent and accepted is visible in the response.
 *
 * `user_id` is stamped by `ingest.ts` from the device row and `account_id` from the
 * account this connection already owns. Neither appears below, which is deliberate:
 * there is no line in this file that a request body could use to choose a tenant.
 */

import { asNumber, asObject, asString, asText } from "./shared.ts";
import type { Row } from "./repo.ts";
import { asInstant, instrumentKind, oneOf, ORDER_STATUSES, ORDER_TYPES, positionSide, side, TIF } from "./ingest-map.ts";

/** The provider's own symbol and its normalised form. Both columns are `not null`. */
function symbols(raw: Record<string, unknown>): { provider: string; normalised: string } | null {
  const provider = asString(raw["symbol"]) ?? asString(raw["providerSymbol"]);
  if (provider === null) return null;
  // Uppercased and nothing else. A broker suffix like `.pro` or `.m` is part of how
  // that broker names the instrument, and stripping it here would merge two symbols
  // that a trader sees as two rows in their own terminal.
  return { provider, normalised: provider.toUpperCase() };
}

/**
 * One open position.
 *
 * CONFLICT KEY: `(user_id, account_id, provider_symbol, side)` — the anonymous
 * `unique` at line 649 of `0008_integrations.sql`. Note it keys on `provider_symbol`
 * and `side`, NOT on `external_id`.
 *
 * THE HEDGE-MODE LIMITATION THIS IMPLIES
 * A MetaTrader account in hedging mode can hold several independent long positions on
 * one symbol, each with its own ticket. That key cannot represent them: all of them
 * collapse onto one row, and `dedupe` keeps the last. The alternative would be adding
 * `external_id` to the unique constraint, which is a migration and not a decision this
 * file gets to make — so the ticket is preserved in `external_id` and in `raw`, the
 * aggregate row is the one the UI shows, and the constraint is the thing to change if
 * hedge-mode accounting is wanted later. Recorded here rather than discovered later
 * from a trader whose three EURUSD positions show as one.
 */
export function positionRow(value: unknown, nowIso: string): Row | null {
  const raw = asObject(value);
  if (raw === null) return null;
  const symbol = symbols(raw);
  if (symbol === null) return null;
  const direction = positionSide(raw["side"] ?? raw["type"] ?? raw["direction"]);
  if (direction === null) return null;

  return {
    external_id: asText(raw["ticket"]) ?? asText(raw["externalId"]),
    provider_symbol: symbol.provider,
    symbol: symbol.normalised,
    instrument_kind: instrumentKind(raw["kind"] ?? raw["instrumentKind"]),
    side: direction,
    quantity: asNumber(raw["volume"]) ?? asNumber(raw["quantity"]) ?? 0,
    entry_price: asNumber(raw["priceOpen"]) ?? asNumber(raw["entryPrice"]),
    mark_price: asNumber(raw["priceCurrent"]) ?? asNumber(raw["markPrice"]),
    unrealised_pnl: asNumber(raw["profit"]),
    leverage: asNumber(raw["leverage"]),
    // `unknown` and not `cross`: MetaTrader margins an account, not a position, so
    // neither exchange answer is true and inventing one would misreport risk.
    margin_mode: "unknown",
    margin: asNumber(raw["margin"]),
    opened_at: asInstant(raw["time"] ?? raw["openedAt"]),
    provider_updated_at: asInstant(raw["timeUpdate"]) ?? nowIso,
    raw,
    updated_at: nowIso,
  };
}

/**
 * One order.
 *
 * CONFLICT KEY: `(user_id, account_id, external_id)` — line 540 of
 * `0008_integrations.sql`. `external_id` is `not null` there, so an order with no
 * ticket is skipped.
 *
 * The column is literally named `type`, quoted in the DDL. Spelled as a plain key
 * here because PostgREST quotes identifiers for us.
 */
export function orderRow(value: unknown, nowIso: string): Row | null {
  const raw = asObject(value);
  if (raw === null) return null;
  const externalId = asText(raw["ticket"]) ?? asText(raw["externalId"]);
  if (externalId === null) return null;
  const symbol = symbols(raw);
  if (symbol === null) return null;
  const direction = side(raw["side"]);
  if (direction === null) return null;

  return {
    external_id: externalId,
    client_order_id: asText(raw["clientOrderId"]),
    provider_symbol: symbol.provider,
    symbol: symbol.normalised,
    instrument_kind: instrumentKind(raw["kind"] ?? raw["instrumentKind"]),
    side: direction,
    type: oneOf(raw["type"] ?? raw["orderType"], ORDER_TYPES, "other"),
    status: oneOf(raw["status"], ORDER_STATUSES, "unknown"),
    quantity: asNumber(raw["volume"]) ?? asNumber(raw["quantity"]) ?? 0,
    filled_quantity: asNumber(raw["volumeFilled"]) ?? asNumber(raw["filledQuantity"]) ?? 0,
    price: asNumber(raw["priceOpen"]) ?? asNumber(raw["price"]),
    average_price: asNumber(raw["averagePrice"]),
    stop_price: asNumber(raw["priceStopLimit"]) ?? asNumber(raw["stopPrice"]),
    time_in_force: oneOf(raw["timeInForce"], TIF, "unknown"),
    position_side: positionSide(raw["positionSide"]),
    // `not null default now()`, so a fallback is needed or the default silently dates
    // a historical order to today and every window query starts including it.
    placed_at: asInstant(raw["timeSetup"] ?? raw["placedAt"]) ?? nowIso,
    provider_updated_at: asInstant(raw["timeDone"]) ?? nowIso,
    raw,
    updated_at: nowIso,
  };
}

/**
 * One deal, which is MetaTrader's word for a fill.
 *
 * CONFLICT KEY: `(user_id, account_id, external_id)` — line 597 of
 * `0008_integrations.sql`. `order_external_id` is text and deliberately not a foreign
 * key there, so a deal may be stored before the order it belongs to arrives.
 *
 * `fee` is commission + swap + the broker's own fee, summed, because the column holds
 * one number and all three are costs the trader actually paid on this fill. Each
 * component survives separately in `raw`, so the split is recoverable; dropping swap
 * would understate the cost of every position held overnight.
 */
export function dealRow(value: unknown, nowIso: string): Row | null {
  const raw = asObject(value);
  if (raw === null) return null;
  const externalId = asText(raw["ticket"]) ?? asText(raw["externalId"]);
  if (externalId === null) return null;
  const symbol = symbols(raw);
  if (symbol === null) return null;
  const direction = side(raw["side"] ?? raw["type"]);
  if (direction === null) return null;

  const commission = asNumber(raw["commission"]) ?? 0;
  const swap = asNumber(raw["swap"]) ?? 0;
  const fee = asNumber(raw["fee"]) ?? 0;

  return {
    external_id: externalId,
    order_external_id: asText(raw["order"]) ?? asText(raw["orderExternalId"]),
    position_external_id: asText(raw["positionId"]) ?? asText(raw["positionExternalId"]),
    provider_symbol: symbol.provider,
    symbol: symbol.normalised,
    instrument_kind: instrumentKind(raw["kind"] ?? raw["instrumentKind"]),
    side: direction,
    quantity: asNumber(raw["volume"]) ?? 0,
    price: asNumber(raw["price"]) ?? 0,
    fee: commission + swap + fee,
    fee_currency: asString(raw["feeCurrency"]) ?? "",
    // MetaTrader does not report which side of the spread a fill was on, and `unknown`
    // is a legitimate value in this enum rather than a failure to look.
    liquidity: "unknown",
    realised_pnl: asNumber(raw["profit"]),
    executed_at: asInstant(raw["time"] ?? raw["executedAt"]) ?? nowIso,
    raw,
    updated_at: nowIso,
  };
}
