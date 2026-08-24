/**
 * Normalised domain objects, turned into the rows the tables actually hold.
 *
 * WHY THIS IS A SEPARATE FILE FROM BOTH THE ENGINE AND THE ADAPTERS
 * An adapter's job ends at a `Execution`: it knows Binance's field names and this
 * platform's, and translating between them is the whole of its purpose. The engine's
 * job is windows, paging and ordering; it must not know that `executedAt` is stored
 * in a column called `executed_at`, because the moment it does, a column rename edits
 * a paging loop. So the conversion lives here, between them, and both sides depend on
 * it rather than on each other.
 *
 * WHY EVERY BUILDER IS WRITTEN OUT INSTEAD OF A GENERIC camelCase → snake_case
 * The naming really is that regular, and a fifteen-line converter would have produced
 * every column below correctly on the day it was written. It is still the wrong
 * choice. A generic converter turns "which columns does this table hold" into a
 * question about a runtime transformation of whatever keys the object happened to
 * carry, so an adapter that invents a field silently writes a column that does not
 * exist — PostgREST rejects the whole batch with a message naming the column, which is
 * survivable — and an adapter that *omits* a field silently writes a row with the
 * column defaulted, which is not survivable, because a missing `fee` defaults to zero
 * and a trader's costs quietly disappear. Written out, the required fields are
 * required by TypeScript, and the file doubles as the one readable statement of what
 * is persisted.
 *
 * WHY `raw` IS ON EVERY ROW
 * The provider's untouched payload, stored beside the normalised columns. It costs
 * storage and it buys the only thing that makes a mapping bug recoverable: when this
 * platform's reading of a field turns out to be wrong, the fix is a migration over
 * `raw` rather than a re-fetch of two years of history that several providers will no
 * longer serve. It is also what "preserve provider raw data" means as a requirement.
 *
 * NO PROVIDER NAME APPEARS IN THIS FILE, and none may. A conditional on `providerId`
 * here would mean the six adapters had not in fact normalised anything.
 */

import type { Row } from "./port.ts";
import type {
  AccountSnapshot,
  Balance,
  Execution,
  Instrument,
  Order,
  Position,
  Transaction,
} from "../core/types.ts";

/**
 * Who the row belongs to.
 *
 * Both ids on every row, always. `user_id` is not redundant beside `account_id`: the
 * conflict keys in `tables.ts` all lead with it so that a row can only ever collide
 * with a row belonging to the same trader, and the RLS policies compare it to
 * `auth.uid()`. A row written without it is a row no policy can match.
 */
export interface RowOwner {
  userId: string;
  accountId: string;
}

/** The two ownership columns, spread into every builder below. */
const owner = (of: RowOwner): Row => ({
  user_id: of.userId,
  account_id: of.accountId,
});

/**
 * The provider's payload, as jsonb.
 *
 * `?? {}` rather than passing a null through, because the column is `not null` with a
 * `'{}'` default and PostgREST sends an explicit null as a null rather than omitting
 * it — so an adapter that left `raw` undefined would fail the whole batch on a
 * not-null violation. An empty object is the honest representation of "the provider
 * sent nothing here", and it keeps a `raw`-based repair query from having to handle
 * two kinds of absence.
 */
const raw = (value: unknown): Row => ({ raw: value ?? {} });

export function instrumentRow(of: RowOwner, item: Instrument): Row {
  return {
    ...owner(of),
    provider_symbol: item.providerSymbol,
    symbol: item.normalised,
    base: item.base,
    quote: item.quote,
    kind: item.kind,
    settle: item.settle ?? null,
    expiry: item.expiry ?? null,
    contract_size: item.contractSize,
    price_precision: item.pricePrecision,
    quantity_precision: item.quantityPrecision,
    min_quantity: item.minQuantity,
    active: item.active,
    ...raw(item.raw),
  };
}

export function orderRow(of: RowOwner, item: Order): Row {
  return {
    ...owner(of),
    external_id: item.externalId,
    client_order_id: item.clientOrderId,
    provider_symbol: item.providerSymbol,
    symbol: item.symbol,
    instrument_kind: item.instrumentKind,
    side: item.side,
    type: item.type,
    status: item.status,
    quantity: item.quantity,
    filled_quantity: item.filledQuantity,
    price: item.price,
    average_price: item.averagePrice,
    stop_price: item.stopPrice,
    time_in_force: item.timeInForce,
    reduce_only: item.reduceOnly,
    post_only: item.postOnly,
    position_side: item.positionSide,
    placed_at: item.placedAt,
    provider_updated_at: item.updatedAt,
    ...raw(item.raw),
  };
}

/**
 * One fill.
 *
 * `order_external_id` is deliberately not resolved to a `provider_orders.id` here.
 * The column is text and nullable in the migration for a reason stated there: a fill's
 * order can be older than the order history the provider will serve, so insisting on a
 * foreign key would mean either rejecting the fill or inventing an order row to hold
 * it. The fill is the record of what happened and is worth more than the link.
 */
export function executionRow(of: RowOwner, item: Execution): Row {
  return {
    ...owner(of),
    external_id: item.externalId,
    order_external_id: item.orderExternalId,
    position_external_id: item.positionExternalId,
    provider_symbol: item.providerSymbol,
    symbol: item.symbol,
    instrument_kind: item.instrumentKind,
    side: item.side,
    quantity: item.quantity,
    price: item.price,
    quote_quantity: item.quoteQuantity,
    fee: item.fee,
    fee_currency: item.feeCurrency,
    liquidity: item.liquidity,
    realised_pnl: item.realisedPnl,
    executed_at: item.executedAt,
    ...raw(item.raw),
  };
}

export function positionRow(of: RowOwner, item: Position): Row {
  return {
    ...owner(of),
    external_id: item.externalId,
    provider_symbol: item.providerSymbol,
    symbol: item.symbol,
    instrument_kind: item.instrumentKind,
    side: item.side,
    quantity: item.quantity,
    entry_price: item.entryPrice,
    mark_price: item.markPrice,
    liquidation_price: item.liquidationPrice,
    unrealised_pnl: item.unrealisedPnl,
    realised_pnl: item.realisedPnl,
    leverage: item.leverage,
    margin_mode: item.marginMode,
    margin: item.margin,
    opened_at: item.openedAt,
    provider_updated_at: item.updatedAt,
    ...raw(item.raw),
  };
}

export function balanceRow(of: RowOwner, item: Balance): Row {
  return {
    ...owner(of),
    asset: item.asset,
    free: item.free,
    locked: item.locked,
    total: item.total,
    ...raw(item.raw),
  };
}

/**
 * One ledger movement, out of a nine-member discriminated union.
 *
 * The union's members carry different fields — a deposit has a network, a funding
 * payment has a rate, a transfer has two account names — and the table holds the
 * superset with the inapplicable ones nullable. Narrowing per `kind` rather than
 * reading optional properties off the union is what makes that safe: under
 * `exactOptionalPropertyTypes` a property that does not exist on the narrowed member
 * is a compile error rather than an `undefined` written as a null, so a tenth
 * transaction kind added to `core/types.ts` stops the build here until its columns are
 * decided. That is the whole point of paying for the switch.
 *
 * `kind` is in the conflict key, per `CONFLICT_KEYS.transactions`, because providers
 * draw their ledger ids from per-endpoint sequences and a deposit can genuinely share
 * an id with a funding payment.
 */
export function transactionRow(of: RowOwner, item: Transaction): Row {
  const base: Row = {
    ...owner(of),
    kind: item.kind,
    external_id: item.externalId,
    amount: item.amount,
    asset: item.asset,
    occurred_at: item.occurredAt,
    status: item.status,
    description: item.description,
    ...raw(item.raw),
  };

  switch (item.kind) {
    case "deposit":
      return { ...base, network: item.network, tx_id: item.txId };
    case "withdrawal":
      return {
        ...base,
        network: item.network,
        tx_id: item.txId,
        fee: item.fee,
        fee_currency: item.feeCurrency,
      };
    case "funding":
      return {
        ...base,
        provider_symbol: item.providerSymbol,
        symbol: item.symbol,
        funding_rate: item.fundingRate,
      };
    case "fee":
    case "interest":
      return { ...base, provider_symbol: item.providerSymbol, symbol: item.symbol };
    case "realisedPnl":
      return {
        ...base,
        provider_symbol: item.providerSymbol,
        symbol: item.symbol,
        position_external_id: item.positionExternalId,
      };
    case "transfer":
      return { ...base, from_account: item.fromAccount, to_account: item.toAccount };
    case "rebate":
    case "adjustment":
      return base;
  }
}

/**
 * The account's own snapshot columns, as a patch rather than a row.
 *
 * An `update` and not an `upsert`: the account row already exists — it was written by
 * `connect` when the credential was verified — and these are the columns that move.
 * Returning a patch keeps that distinction in the type rather than in a comment, so a
 * caller cannot upsert this and create a second account row for the same account.
 *
 * `snapshot_raw` is a separate column from the account's own `raw`. The account's
 * `raw` is what the provider said when the account was discovered and does not change;
 * this is what it said about the balance a moment ago, and it is overwritten on every
 * sync. Sharing one column would mean each snapshot destroyed the discovery payload
 * that identifies the account.
 *
 * NO BUILDER HERE WRITES `updated_at`, on this table or any other. Every one of these
 * tables carries a `before update ... touch_updated_at()` trigger from migration 0008,
 * so the column is the database's to maintain. Setting it from here would put a second
 * writer on it whose clock is the Edge Function's rather than Postgres's, and the two
 * disagreeing is exactly the kind of thing that gets noticed only while debugging
 * something else. `observed_at` is the provider's instant and is ours to write; the
 * row's own maintenance timestamp is not.
 */
export function accountSnapshotPatch(item: AccountSnapshot): Row {
  return {
    provider_name: item.providerName,
    currency: item.currency,
    balance: item.balance,
    equity: item.equity,
    leverage: item.leverage,
    margin_used: item.marginUsed,
    margin_free: item.marginFree,
    unrealised_pnl: item.unrealisedPnl,
    observed_at: item.observedAt,
    snapshot_raw: item.raw ?? {},
  };
}
