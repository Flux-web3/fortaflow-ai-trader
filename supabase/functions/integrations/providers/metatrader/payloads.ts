/**
 * The connector's wire shape, and the guards that refuse anything else.
 *
 * FortaFlow no longer asks a vendor for MetaTrader data. A Python connector runs on the
 * trader's own Windows machine, reads their already-signed-in MT5 terminal through an
 * 18-function allowlist that contains no trading call, and POSTs batches to
 * `supabase/functions/connector/`. The authoritative definition of what it sends is
 * `connector/fortaflow_connector/adapters/mt5.py` — the `_ACCOUNT`, `_POSITION`, `_ORDER`
 * and `_DEAL` specs there — and every type in this file is a transcription of one of
 * them. When those specs change, this file is what has to change with them.
 *
 * WHAT THE CONNECTOR DOES AND DOES NOT DO
 * It translates and nothing else: `snake_case` → `camelCase`, integer enums widened back
 * to their MetaQuotes names (`type=0` → `"DEAL_TYPE_BUY"`), epoch times to ISO-8601 UTC,
 * tickets to strings. It does not normalise. FortaFlow's schema contract stays on
 * FortaFlow's servers — in `map/` next door — because a connector that owned it would put
 * that contract on the trader's own machine, where every change becomes a redeploy
 * someone else has to perform. See `docs/integrations/mt5-connector-plan.md` §9.
 *
 * FOUR THINGS ABOUT THE WIRE THAT LOOK LIKE DETAILS
 *
 * 1. TICKETS ARE STRINGS, AND `0` IS NOT A TICKET. The terminal numbers tickets and uses
 *    `0` for "no attached order/position". The connector emits `null` for that case and a
 *    decimal string otherwise, so nothing downstream can round a 64-bit ticket through a
 *    float. Every ticket-shaped field here is therefore `string | null`.
 *
 * 2. UNSET STOPS ARE `null`, NOT `0`. The terminal has no null, so an untouched stop reads
 *    back as `0.0`. The connector collapses that to `null`; `scalars.ts` `level()` does it
 *    again on this side, because two independent guards on a field where a zero would be
 *    read as "stop at the bottom of the price scale" is the correct amount of paranoia.
 *
 * 3. AN UNRECOGNISED ENUM ARRIVES AS `null` WITH A BATCH NOTE — never as a synthesised
 *    name. `EnumTable.widen` in `connector/fortaflow_connector/enums/_table.py` returns
 *    `Widened(None, value, note)` for an integer it has no name for. So every enum field
 *    below is nullable, and that null means "the connector saw a value it could not name",
 *    which is a different fact from "the terminal did not publish the field".
 *
 * 4. SIX ENUM FIELDS ARE FORWARDED AS RAW INTEGERS. `reason`, `typeTime`, `typeFilling`,
 *    `tradeMode`, `marginMode` and `marginSoMode` are outside the connector's five enum
 *    tables, so they arrive as the integers MQL5 returned, with a note saying so on every
 *    batch containing one. They are typed `number | null` here and widened in `map/`,
 *    where the table can carry its own provenance note about which numberings are
 *    documented and which are inferred.
 *
 * WHY THE ENUM FIELDS ARE `string | null` AND NOT A UNION
 * The names the connector knows today are exported below as frozen arrays, and the
 * mappers' lookup tables are keyed on exactly those strings. The *fields* are still typed
 * `string | null` on purpose: a guard that narrowed them to today's union would erase the
 * name of a value MetaQuotes adds tomorrow, and `map/deals.ts` deliberately carries an
 * unrecognised deal type into the ledger with its name attached rather than dropping the
 * row. A validator must not be the reason a future name becomes indistinguishable from a
 * corrupt one.
 */

import { level, num, text } from "./scalars.ts";

/* ------------------------------------------------------------------ */
/* The enum names the connector widens integers into                   */
/* ------------------------------------------------------------------ */

/**
 * MetaQuotes' own spellings, transcribed from `connector/fortaflow_connector/enums/`.
 *
 * These are MetaQuotes' names, not MetaApi's, which is why the lookup tables in `map/`
 * survived the change of transport verbatim: MetaApi was passing the platform's own
 * constant names through, and so is the connector. Exported as values rather than as
 * types alone so a test can assert that every name the connector can emit has a mapping
 * on this side — a name the tables do not cover is a row that lands on a default branch.
 */
export const MT5_POSITION_TYPES = ["POSITION_TYPE_BUY", "POSITION_TYPE_SELL"] as const;

export const MT5_ORDER_TYPES = [
  "ORDER_TYPE_BUY",
  "ORDER_TYPE_SELL",
  "ORDER_TYPE_BUY_LIMIT",
  "ORDER_TYPE_SELL_LIMIT",
  "ORDER_TYPE_BUY_STOP",
  "ORDER_TYPE_SELL_STOP",
  "ORDER_TYPE_BUY_STOP_LIMIT",
  "ORDER_TYPE_SELL_STOP_LIMIT",
  "ORDER_TYPE_CLOSE_BY",
] as const;

export const MT5_ORDER_STATES = [
  "ORDER_STATE_STARTED",
  "ORDER_STATE_PLACED",
  "ORDER_STATE_CANCELED",
  "ORDER_STATE_PARTIAL",
  "ORDER_STATE_FILLED",
  "ORDER_STATE_REJECTED",
  "ORDER_STATE_EXPIRED",
  "ORDER_STATE_REQUEST_ADD",
  "ORDER_STATE_REQUEST_MODIFY",
  "ORDER_STATE_REQUEST_CANCEL",
] as const;

export const MT5_DEAL_TYPES = [
  "DEAL_TYPE_BUY",
  "DEAL_TYPE_SELL",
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
  /**
   * The last three drop the `TYPE_` infix, and that is MetaQuotes' spelling rather than a
   * transcription slip. `ENUM_DEAL_TYPE` really does end `DEAL_DIVIDEND`,
   * `DEAL_DIVIDEND_FRANKED`, `DEAL_TAX`, which is why the connector's table
   * (`connector/fortaflow_connector/enums/deals.py`) carries the same inconsistency with its
   * own note saying it is deliberate. Anyone "fixing" either list to be uniform breaks the
   * lookup in `map/deals.ts`, since the string that arrives is the one MQL5 declares.
   */
  "DEAL_DIVIDEND",
  "DEAL_DIVIDEND_FRANKED",
  "DEAL_TAX",
] as const;

export const MT5_DEAL_ENTRIES = [
  "DEAL_ENTRY_IN",
  "DEAL_ENTRY_OUT",
  "DEAL_ENTRY_INOUT",
  "DEAL_ENTRY_OUT_BY",
] as const;

export type Mt5PositionType = (typeof MT5_POSITION_TYPES)[number];
export type Mt5OrderType = (typeof MT5_ORDER_TYPES)[number];
export type Mt5OrderState = (typeof MT5_ORDER_STATES)[number];
export type Mt5DealType = (typeof MT5_DEAL_TYPES)[number];
export type Mt5DealEntry = (typeof MT5_DEAL_ENTRIES)[number];

/* ------------------------------------------------------------------ */
/* The four row shapes                                                 */
/* ------------------------------------------------------------------ */

/**
 * `account_info()`, as the connector sends it.
 *
 * Every field is present-and-nullable rather than optional. The connector writes each key
 * unconditionally — `_map()` assigns `out[key]` for every field in the spec — so absence
 * on the wire means the row did not come from this connector, and the guards below turn
 * that into `null` rather than `undefined`. Total fields make the mappers total functions,
 * which is worth more here than distinguishing two kinds of missing.
 */
export interface ConnectorAccount {
  /** `"mt5"`. The connector stamps it; the MetaTrader5 package speaks to nothing else. */
  platform: string | null;
  /** The MT login. `provider_accounts.external_id` is the decimal string of this. */
  login: number | null;
  name: string;
  server: string;
  currency: string;
  /** The broker. `AccountSnapshot.providerName` comes from here. */
  company: string;
  /** Raw `ENUM_ACCOUNT_TRADE_MODE`. Widened in `map/accounts.ts`. */
  tradeMode: number | null;
  /** Raw `ENUM_ACCOUNT_MARGIN_MODE`. Widened in `map/positions.ts`. */
  marginMode: number | null;
  /** Raw `ENUM_ACCOUNT_STOPOUT_MODE`. Not read by any mapper; kept for `raw`. */
  marginSoMode: number | null;
  leverage: number | null;
  limitOrders: number | null;
  currencyDigits: number | null;
  /**
   * `ACCOUNT_TRADE_ALLOWED` and `ACCOUNT_TRADE_EXPERT`, the two flags `mapPermissions`
   * is now derived from. What they actually mean is discussed at length there, including
   * what remains unverified about them.
   */
  tradeAllowed: boolean | null;
  tradeExpert: boolean | null;
  fifoClose: boolean | null;
  balance: number | null;
  credit: number | null;
  /** Floating P&L across every open position. Read, not computed — see `map/accounts.ts`. */
  profit: number | null;
  equity: number | null;
  margin: number | null;
  marginFree: number | null;
  marginLevel: number | null;
  marginSoCall: number | null;
  marginSoSo: number | null;
  marginInitial: number | null;
  marginMaintenance: number | null;
  assets: number | null;
  liabilities: number | null;
  commissionBlocked: number | null;
}

/** One row from `positions_get()`. */
export interface ConnectorPosition {
  /** `POSITION_TICKET`. The identity, and never `null` on a row that passed the guard. */
  ticket: string;
  /**
   * `POSITION_IDENTIFIER` — the id that survives a partial close where `ticket` can
   * change on a netting account. Carried so a future reconciliation can prefer it; the
   * mapper keys on `ticket` today because that is what the connector's own ingest wrote.
   */
  identifier: string | null;
  time: string | null;
  timeMsc: string | null;
  timeUpdate: string | null;
  timeUpdateMsc: string | null;
  magic: number | null;
  /** Raw `ENUM_POSITION_REASON`. Not mapped; kept for `raw`. */
  reason: number | null;
  volume: number | null;
  priceOpen: number | null;
  priceCurrent: number | null;
  swap: number | null;
  /**
   * The single `profit` the terminal publishes: the *unrealised* figure. There is no
   * realised counterpart on a position row and inventing one is the largest data loss in
   * this migration — `map/positions.ts` documents exactly what happens instead.
   */
  profit: number | null;
  /** Already `null` when unset, and put through `level()` again on this side. */
  sl: number | null;
  tp: number | null;
  symbol: string;
  comment: string;
  /** The broker's exchange-side id, not FortaFlow's `externalId`. */
  externalId: string;
  /** `POSITION_TYPE_BUY` / `POSITION_TYPE_SELL`, or `null` if unrecognised upstream. */
  type: string | null;
}

/** One row from `orders_get()` or `history_orders_get()`. The same shape serves both. */
export interface ConnectorOrder {
  ticket: string;
  /** The position this order acted on. Absent on a pending order that never filled. */
  positionId: string | null;
  /** `ORDER_POSITION_BY_ID` — the opposite ticket of a close-by. MT5 hedging only. */
  positionById: string | null;
  timeSetup: string | null;
  timeSetupMsc: string | null;
  timeDone: string | null;
  timeDoneMsc: string | null;
  timeExpiration: string | null;
  magic: number | null;
  reason: number | null;
  /** Raw `ENUM_ORDER_TYPE_TIME`. Widened in `map/orders.ts`. */
  typeTime: number | null;
  /** Raw `ENUM_ORDER_TYPE_FILLING`. Widened in `map/orders.ts`, with a caveat. */
  typeFilling: number | null;
  /** What was asked for. */
  volumeInitial: number | null;
  /** What is left. `filledQuantity` is the subtraction — see `map/orders.ts`. */
  volumeCurrent: number | null;
  priceOpen: number | null;
  priceCurrent: number | null;
  sl: number | null;
  tp: number | null;
  /** The limit leg of a stop-limit order. `null` on every other type. */
  priceStoplimit: number | null;
  symbol: string;
  comment: string;
  externalId: string;
  type: string | null;
  state: string | null;
}

/** One row from `history_deals_get()`. Fills, and also every money movement. */
export interface ConnectorDeal {
  ticket: string;
  /** The order that produced the deal. `DEAL_ORDER`; `null` on a balance operation. */
  order: string | null;
  positionId: string | null;
  time: string | null;
  /** Millisecond precision. Preferred over `time` because two deals can share a second. */
  timeMsc: string | null;
  magic: number | null;
  reason: number | null;
  volume: number | null;
  price: number | null;
  commission: number | null;
  swap: number | null;
  /** The realised result of the deal, and the amount of a balance operation. */
  profit: number | null;
  /**
   * `DEAL_FEE` — a charge MT5 books separately from `commission`. MetaApi had no
   * equivalent field, so nothing read it before; `map/deals.ts` now does.
   */
  fee: number | null;
  symbol: string;
  comment: string;
  externalId: string;
  type: string | null;
  entry: string | null;
}

/**
 * A whole ingest batch, as the connector's `SyncBatch` serialises.
 *
 * The adapter does not receive one of these — batches arrive at the `connector` Edge
 * Function, which stores the rows and keeps each untouched object in a `raw` column. The
 * type is here because it is the contract the two halves agree on, and because a test
 * that builds a batch and pushes it through the guards is testing the same shape the
 * connector emits rather than a re-typed copy of it.
 */
export interface ConnectorBatch {
  account: ConnectorAccount | null;
  positions: ConnectorPosition[];
  orders: ConnectorOrder[];
  deals: ConnectorDeal[];
  /**
   * Free text the connector attaches when something was degraded: an unrecognised enum,
   * a raw integer forwarded unwidened, a terminal call that returned an error rather than
   * an empty list. Never parsed — it is for a human reading a job row.
   */
  notes: string[];
}

/* ------------------------------------------------------------------ */
/* The guards                                                          */
/* ------------------------------------------------------------------ */

/**
 * A JSON object, or null.
 *
 * Arrays are refused explicitly. `typeof [] === "object"` and a mapper handed an array
 * would read every field as `undefined` and produce a row of nulls that looks like a
 * quiet terminal rather than a wrong shape.
 */
const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A decimal ticket string, or null. `""` and `"0"` are both "no ticket". */
function ticket(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed && trimmed !== "0" ? trimmed : null;
  }
  // The connector sends strings. A number here means something re-serialised the row on
  // the way through — accepted rather than dropped, because refusing it would lose a real
  // ticket over a transport detail, and `Number.isSafeInteger` is what stops a 2^53 ticket
  // arriving as an approximation and being written down as fact.
  if (typeof value === "number" && Number.isSafeInteger(value) && value !== 0) {
    return String(value);
  }
  return null;
}

/** An integer, or null. Used for the six enum fields forwarded unwidened. */
function integer(value: unknown): number | null {
  const parsed = num(value);
  return parsed === null ? null : Math.trunc(parsed);
}

/**
 * A three-state boolean.
 *
 * `null` is preserved rather than coerced, because these feed `KeyPermissions` where
 * `null` is not `false` (`docs/integrations/security.md:62-63`). `Boolean(undefined)` is
 * the one-character version of the bug that rule exists to prevent.
 */
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

/** An ISO instant as the connector wrote it, or null. Parsed by `scalars.isoOrNull`. */
const instant = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

/** An enum name, verbatim. Not narrowed — see the header for why. */
const name = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * The account block, or null when it carries no login.
 *
 * The login is the only identifier a terminal offers that survives a restart, a reinstall
 * and a broker-side password change, and `provider_accounts.external_id` is derived from
 * it. A snapshot without one cannot be attributed to an account, so it is refused rather
 * than stored under a fabricated id that the next batch would not match — the same rule
 * `connector/ingest-map.ts:132-137` applies on the way in.
 */
export function asConnectorAccount(value: unknown): ConnectorAccount | null {
  const row = asObject(value);
  if (row === null) return null;
  const login = integer(row["login"]);
  if (login === null) return null;

  return {
    platform: name(row["platform"]),
    login,
    name: text(row["name"]),
    server: text(row["server"]),
    currency: text(row["currency"]),
    company: text(row["company"]),
    tradeMode: integer(row["tradeMode"]),
    marginMode: integer(row["marginMode"]),
    marginSoMode: integer(row["marginSoMode"]),
    leverage: integer(row["leverage"]),
    limitOrders: integer(row["limitOrders"]),
    currencyDigits: integer(row["currencyDigits"]),
    tradeAllowed: flag(row["tradeAllowed"]),
    tradeExpert: flag(row["tradeExpert"]),
    fifoClose: flag(row["fifoClose"]),
    balance: num(row["balance"]),
    credit: num(row["credit"]),
    profit: num(row["profit"]),
    equity: num(row["equity"]),
    margin: num(row["margin"]),
    marginFree: num(row["marginFree"]),
    marginLevel: num(row["marginLevel"]),
    marginSoCall: num(row["marginSoCall"]),
    marginSoSo: num(row["marginSoSo"]),
    marginInitial: num(row["marginInitial"]),
    marginMaintenance: num(row["marginMaintenance"]),
    assets: num(row["assets"]),
    liabilities: num(row["liabilities"]),
    commissionBlocked: num(row["commissionBlocked"]),
  };
}

/** One position, or null when it has no ticket to be keyed on. */
export function asConnectorPosition(value: unknown): ConnectorPosition | null {
  const row = asObject(value);
  if (row === null) return null;
  const id = ticket(row["ticket"]);
  if (id === null) return null;

  return {
    ticket: id,
    identifier: ticket(row["identifier"]),
    time: instant(row["time"]),
    timeMsc: instant(row["timeMsc"]),
    timeUpdate: instant(row["timeUpdate"]),
    timeUpdateMsc: instant(row["timeUpdateMsc"]),
    magic: integer(row["magic"]),
    reason: integer(row["reason"]),
    volume: num(row["volume"]),
    priceOpen: num(row["priceOpen"]),
    priceCurrent: num(row["priceCurrent"]),
    swap: num(row["swap"]),
    profit: num(row["profit"]),
    sl: level(row["sl"]),
    tp: level(row["tp"]),
    symbol: text(row["symbol"]),
    comment: text(row["comment"]),
    externalId: text(row["externalId"]),
    type: name(row["type"]),
  };
}

/** One order, working or historical, or null when it has no ticket. */
export function asConnectorOrder(value: unknown): ConnectorOrder | null {
  const row = asObject(value);
  if (row === null) return null;
  const id = ticket(row["ticket"]);
  if (id === null) return null;

  return {
    ticket: id,
    positionId: ticket(row["positionId"]),
    positionById: ticket(row["positionById"]),
    timeSetup: instant(row["timeSetup"]),
    timeSetupMsc: instant(row["timeSetupMsc"]),
    timeDone: instant(row["timeDone"]),
    timeDoneMsc: instant(row["timeDoneMsc"]),
    timeExpiration: instant(row["timeExpiration"]),
    magic: integer(row["magic"]),
    reason: integer(row["reason"]),
    typeTime: integer(row["typeTime"]),
    typeFilling: integer(row["typeFilling"]),
    volumeInitial: num(row["volumeInitial"]),
    volumeCurrent: num(row["volumeCurrent"]),
    priceOpen: num(row["priceOpen"]),
    priceCurrent: num(row["priceCurrent"]),
    sl: level(row["sl"]),
    tp: level(row["tp"]),
    priceStoplimit: level(row["priceStoplimit"]),
    symbol: text(row["symbol"]),
    comment: text(row["comment"]),
    externalId: text(row["externalId"]),
    type: name(row["type"]),
    state: name(row["state"]),
  };
}

/** One deal, or null when it has no ticket. */
export function asConnectorDeal(value: unknown): ConnectorDeal | null {
  const row = asObject(value);
  if (row === null) return null;
  const id = ticket(row["ticket"]);
  if (id === null) return null;

  return {
    ticket: id,
    order: ticket(row["order"]),
    positionId: ticket(row["positionId"]),
    time: instant(row["time"]),
    timeMsc: instant(row["timeMsc"]),
    magic: integer(row["magic"]),
    reason: integer(row["reason"]),
    volume: num(row["volume"]),
    price: num(row["price"]),
    commission: num(row["commission"]),
    swap: num(row["swap"]),
    profit: num(row["profit"]),
    fee: num(row["fee"]),
    symbol: text(row["symbol"]),
    comment: text(row["comment"]),
    externalId: text(row["externalId"]),
    type: name(row["type"]),
    entry: name(row["entry"]),
  };
}

/**
 * Every row in a collection that passed its guard, in order.
 *
 * Rows that fail are dropped, not defaulted. A position with no ticket cannot be keyed,
 * upserted or reconciled, and a synthesised key would create a row that duplicates itself
 * on the next sync. Dropping is visible in the counts; a fabricated id is not.
 */
const rows = <T>(value: unknown, guard: (row: unknown) => T | null): T[] => {
  if (!Array.isArray(value)) return [];
  const kept: T[] = [];
  for (const row of value) {
    const parsed = guard(row);
    if (parsed !== null) kept.push(parsed);
  }
  return kept;
};

export const asConnectorPositions = (value: unknown): ConnectorPosition[] =>
  rows(value, asConnectorPosition);

export const asConnectorOrders = (value: unknown): ConnectorOrder[] =>
  rows(value, asConnectorOrder);

export const asConnectorDeals = (value: unknown): ConnectorDeal[] => rows(value, asConnectorDeal);

/** A whole batch through the guards, for the test that drives the real wire shape. */
export const asConnectorBatch = (value: unknown): ConnectorBatch => {
  const body = asObject(value) ?? {};
  const notes = Array.isArray(body["notes"])
    ? body["notes"].filter((note): note is string => typeof note === "string")
    : [];

  return {
    account: asConnectorAccount(body["account"]),
    positions: asConnectorPositions(body["positions"]),
    orders: asConnectorOrders(body["orders"]),
    deals: asConnectorDeals(body["deals"]),
    notes,
  };
};
