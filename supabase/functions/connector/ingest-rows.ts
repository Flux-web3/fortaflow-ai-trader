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
 *
 * THE KEY NAMES BELOW ARE THE CONNECTOR'S, NOT ONES CHOSEN HERE
 * Every read is spelled the way `adapters/mt5.py` emits it — `state` and not `status`,
 * `volumeInitial` and not `volume`, `priceStoplimit` with a lower-case `l`, `sl` and
 * `tp` and not `stopLoss` and `takeProfit`. That is not cosmetic. A key this file reads
 * and the connector never sends is not an error anywhere: the read returns undefined,
 * the value falls through to a default or to null, and the row is stored looking
 * complete. Every one of those mismatches has already been shipped once, and between
 * them they emptied three tables and zeroed two columns while every request returned
 * 200. Before changing a key here, check it against the `_spec` blocks at
 * `adapters/mt5.py:208-238` and the assertions in `connector/tests/test_adapter_mt5.py`.
 * Older spellings are kept as fallbacks so a connector already in the field keeps
 * working, but the connector's own name goes first.
 */

import { asNumber, asObject, asString, asText } from "./shared.ts";
import type { Row } from "./repo.ts";
import {
  asInstant,
  instrumentKind,
  oneOf,
  orderStatus,
  orderType,
  positionSide,
  priceLevel,
  side,
  TIF,
} from "./ingest-map.ts";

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
    // The protective levels attached to the position, through `priceLevel` so that
    // MetaTrader's `0.0` for "not set" cannot be stored as a stop at zero. See the note
    // on that function and `0012_mt5_connector.sql:199-202`.
    stop_loss: priceLevel(raw["sl"] ?? raw["stopLoss"]),
    take_profit: priceLevel(raw["tp"] ?? raw["takeProfit"]),
    // Accrued overnight financing, signed as MetaTrader reports it: a carry trade earns
    // it. Nothing is negated or absolute-valued here, because the sign is the fact.
    swap: asNumber(raw["swap"]),
    // Normally null, and that is the terminal's answer rather than a gap in this
    // mapper: `positions_get()` publishes no commission field, so `_POSITION` in
    // `adapters/mt5.py:208-217` has none to forward. It is read because a payload from
    // any other source may carry one, and because null here means "not reported" while
    // a zero would assert the position was opened free.
    commission: asNumber(raw["commission"]),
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
/**
 * How much of an order has filled.
 *
 * `volumeCurrent` is what is LEFT, not what filled — `payloads.ts:254` and
 * `adapters/mt5.py:224` both carry that reading — so this is a subtraction, and taking
 * the field as the fill would invert the answer on every partially filled order. The
 * result is clamped into `[0, quantity]` because a remainder larger than the initial
 * volume is arithmetically impossible and has been observed from broker bridges on
 * rejected orders, and a negative filled quantity is a number no consumer expects.
 *
 * With no remainder to subtract, the status decides: a filled order filled completely
 * and anything else filled nothing. That is coarser, and it is the right fallback,
 * because treating an absent remainder as zero would report every cancelled pending
 * order as fully filled. Copied from `map/orders.ts:140-158` so the two mappers cannot
 * disagree about one order.
 */
function filledQuantity(raw: Record<string, unknown>, quantity: number, status: string): number {
  const explicit = asNumber(raw["volumeFilled"]) ?? asNumber(raw["filledQuantity"]);
  if (explicit !== null) return explicit;
  const remaining = asNumber(raw["volumeCurrent"]);
  if (remaining === null) return status === "filled" ? quantity : 0;
  return Math.min(Math.max(quantity - Math.abs(remaining), 0), quantity);
}

export function orderRow(value: unknown, nowIso: string): Row | null {
  const raw = asObject(value);
  if (raw === null) return null;
  const externalId = asText(raw["ticket"]) ?? asText(raw["externalId"]);
  if (externalId === null) return null;
  const symbol = symbols(raw);
  if (symbol === null) return null;
  // `type` is the fallback and not an afterthought: the connector sends no `side` key on
  // an order at all, only `ORDER_TYPE_BUY_LIMIT` and its eight siblings, so without this
  // every order a terminal reported was dropped here.
  const direction = side(raw["side"] ?? raw["type"]);
  if (direction === null) return null;

  // `state`, because that is what `adapters/mt5.py:227` names the field. `status` stays
  // as a fallback for a payload that already speaks this schema's vocabulary.
  const status = orderStatus(raw["state"] ?? raw["status"]);
  // `volumeInitial` is the order as placed. `volume` alone is not a key MetaTrader's
  // order object has, so reading it first left every quantity at the zero default.
  const quantity =
    asNumber(raw["volumeInitial"]) ?? asNumber(raw["volume"]) ?? asNumber(raw["quantity"]) ?? 0;

  return {
    external_id: externalId,
    client_order_id: asText(raw["clientOrderId"]),
    provider_symbol: symbol.provider,
    symbol: symbol.normalised,
    instrument_kind: instrumentKind(raw["kind"] ?? raw["instrumentKind"]),
    side: direction,
    type: orderType(raw["type"] ?? raw["orderType"]),
    status,
    quantity,
    filled_quantity: filledQuantity(raw, quantity, status),
    price: asNumber(raw["priceOpen"]) ?? asNumber(raw["price"]),
    average_price: asNumber(raw["averagePrice"]),
    // `priceStoplimit` with a lower-case `l`. That is what `_camel` produces from
    // `price_stoplimit` and what `connector/tests/test_adapter_mt5.py:176` pins, so the
    // camel-cased spelling this line used to read never matched anything the connector
    // sent. Through `priceLevel` because an unset stop-limit price is `0.0` too.
    stop_price: priceLevel(raw["priceStoplimit"] ?? raw["priceStopLimit"] ?? raw["stopPrice"]),
    // Attached protective levels, which are not the same thing as `stop_price`:
    // `0012_mt5_connector.sql:215-222` explains that `stop_price` triggers the pending
    // order into existence while these two are inherited by the position it becomes.
    stop_loss: priceLevel(raw["sl"] ?? raw["stopLoss"]),
    take_profit: priceLevel(raw["tp"] ?? raw["takeProfit"]),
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
 *
 * `commission` and `swap` are now written to their own columns as well, added by
 * `0014_provider_read_surface.sql`. `fee` is UNCHANGED and still the sum — a reader that
 * adds all three would double-count, which is why the sum keeps the name it already had
 * rather than the two components being subtracted out of it. Neither is negated nor
 * made absolute: MetaTrader reports commission negative when charged and swap signed
 * either way, and re-signing them here would misreport the cost of a carry trade.
 * Nullable and left null when the payload does not carry them, because zero would
 * assert the fill was free.
 */
export function dealRow(value: unknown, nowIso: string): Row | null {
  const raw = asObject(value);
  if (raw === null) return null;
  const externalId = asText(raw["ticket"]) ?? asText(raw["externalId"]);
  if (externalId === null) return null;
  const symbol = symbols(raw);
  if (symbol === null) return null;
  // Only `DEAL_TYPE_BUY` and `DEAL_TYPE_SELL` have a side, so only fills get this far.
  // A commission sweep, a balance adjustment, a charge, interest, a dividend, tax and a
  // cancelled deal all arrive in this same array and all of them leave here as null.
  // THAT IS CORRECT AND NOT A GAP TO CLOSE: they are money movements, not trades, and
  // `provider_executions` is a table of fills. Giving one of them a side to stop it
  // being skipped would put a trade the trader never made into their history and into
  // every statistic computed from it. They belong in `provider_transactions`, which this
  // phase does not write — `map/deals.ts:319-364` shows how the sibling path sorts them.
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
    commission: asNumber(raw["commission"]),
    swap: asNumber(raw["swap"]),
    fee_currency: asString(raw["feeCurrency"]) ?? "",
    // The two identity fields `0012_mt5_connector.sql:224-237` added and nothing has
    // written since. `magic` is how an Expert Advisor stamps its own trades and is the
    // only reliable way to tell an automated fill from a manual one; `comment` is
    // broker-set text and is where a stop-out, a margin call and a partial close
    // announce themselves. Both were reaching this function inside `raw` and stopping
    // there, which left the journal unable to make either distinction.
    //
    // `magic` goes through `asText` because the column is text: MetaTrader declares the
    // field `ulong`, whose top half does not fit in a signed bigint, and an EA using a
    // hash-derived magic would otherwise overflow on insert and silently reject that
    // trader's fills.
    magic: asText(raw["magic"]),
    comment: asString(raw["comment"]),
    // MetaTrader does not report which side of the spread a fill was on, and `unknown`
    // is a legitimate value in this enum rather than a failure to look.
    liquidity: "unknown",
    realised_pnl: asNumber(raw["profit"]),
    executed_at: asInstant(raw["time"] ?? raw["executedAt"]) ?? nowIso,
    raw,
    updated_at: nowIso,
  };
}
