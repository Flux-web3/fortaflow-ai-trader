/**
 * Bybit V5 payloads → the normalised model in `core/types.ts`.
 *
 * EVERY NUMBER BYBIT SENDS IS A DECIMAL STRING, AND THAT IS A FEATURE
 * `execQty: "0.001"`, `execPrice: "94215.10"`, `walletBalance: "12043.98211"`. The
 * strings are exact; the moment they become binary floats they are not. `core/types.ts`
 * types `Execution.price`, `Balance.total` and the rest as `number`, so the conversion
 * has to happen — but it happens exactly once, at this boundary, through `num()` below,
 * and the provider's original string survives verbatim in `raw` on every row. When a
 * trader disputes a figure, the evidence is the string Bybit sent and not our rendering
 * of it, which is the whole reason `raw` is on every table.
 *
 * No arithmetic is performed on these values anywhere in this provider, with one
 * declared exception noted at `toBalance()`. Summing fees or netting a P&L in float here
 * would put a rounding error into a number the trader checks against Bybit's own screen,
 * and they would be right and we would be wrong.
 *
 * FIELD NAMES ARE TRANSCRIBED FROM THE V5 DOCUMENTATION, NOT REMEMBERED
 * Each interface below names its endpoint. Where a field is absent from an endpoint that
 * a reader would expect to have it — no realised P&L on a fill, no margin mode on a
 * position — the comment says so and the normalised field is null, because a null is
 * visibly missing and an invented value is invisibly wrong.
 */

import type {
  Balance,
  Execution,
  Instrument,
  IsoInstant,
  Liquidity,
  Order,
  OrderStatus,
  OrderType,
  Position,
  PositionSide,
  Side,
  SymbolRef,
  TimeInForce,
  Transaction,
} from "../../core/types.ts";
import type { BybitCategory } from "./symbols.ts";
import { BybitSymbolTable } from "./symbols.ts";

/**
 * A decimal string → number, with `""` and absent both becoming null.
 *
 * Bybit uses the empty string for "not applicable" on a great many fields — `liqPrice`
 * on a position with no liquidation price, `feeCurrency` on a fill that was not charged,
 * `deliveryFeeRate` on a perpetual — and `Number("")` is `0`, which would render a
 * liquidation price of zero on every safely-margined position.
 */
export const num = (value: string | number | undefined | null): number | null => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Where the normalised type demands a number rather than allowing null. */
export const numOr = (value: string | number | undefined | null, fallback: number): number =>
  num(value) ?? fallback;

/**
 * Bybit's epoch-milliseconds-as-a-string → an ISO instant.
 *
 * Returns undefined for `"0"` and `""`, which Bybit uses for "never" rather than
 * omitting the field. `new Date(0).toISOString()` is 1970, and a fill dated 1970 sorts
 * to the front of a trader's history and stays there.
 */
export const isoFromMs = (value: string | number | undefined): IsoInstant | undefined => {
  const ms = num(value);
  if (ms === null || ms <= 0) return undefined;
  return new Date(ms).toISOString();
};

/** `"Buy"` / `"Sell"` → our lower-case side. Bybit also sends `""` and `"None"`. */
const sideOf = (value: string | undefined): Side | null => {
  if (value === "Buy") return "buy";
  if (value === "Sell") return "sell";
  return null;
};

/**
 * `SymbolRef` for a row, from the instrument table when it is there.
 *
 * Both strings land on the row rather than being joined at read time, because the
 * instrument list is what Bybit lists *today* and a fill from eighteen months ago may
 * name a market that has since been delisted. A history that cannot render its own
 * delisted symbols is a history with holes in it.
 */
export function symbolRefOf(
  providerSymbol: string,
  category: BybitCategory,
  symbols: BybitSymbolTable,
): SymbolRef {
  const parts = symbols.parse(providerSymbol, category);
  return { providerSymbol, symbol: parts.normalised, instrumentKind: parts.kind };
}

/* ------------------------------------------------------------------ */
/* Executions — GET /v5/execution/list                                 */
/* ------------------------------------------------------------------ */

/** One row of `result.list` from `GET /v5/execution/list`. */
export interface BybitExecutionRow {
  execId?: string;
  orderId?: string;
  orderLinkId?: string;
  symbol?: string;
  side?: string;
  execPrice?: string;
  execQty?: string;
  execValue?: string;
  execFee?: string;
  feeCurrency?: string;
  execType?: string;
  execTime?: string;
  isMaker?: boolean;
  feeRate?: string;
  closedSize?: string;
  seq?: number;
  [key: string]: unknown;
}

/**
 * One fill → `Execution`.
 *
 * THE FEE SIGN IS INVERTED HERE AND THAT IS DELIBERATE
 * `Execution.fee` is signed negative when the fill cost the trader. Bybit reports
 * `execFee` as a positive amount charged, and as a *negative* amount on the maker
 * programmes that pay a rebate. Negating covers both: a charge becomes negative and a
 * rebate becomes positive, which is exactly what the normalised field means. Getting
 * this backwards would make every fee improve the trader's P&L.
 *
 * WHAT IS NULL AND WHY
 * `realisedPnl` is null on every row. `/v5/execution/list` publishes `closedSize` — how
 * much of a position the fill closed — but no realised result; that lives on
 * `/v5/position/closed-pnl`, which is a separate endpoint this adapter does not read.
 * Deriving a P&L from `closedSize` and an entry price we do not have would be an
 * invention, and an invented P&L is the single worst row this system could write.
 *
 * `positionExternalId` is null because the execution payload carries no `positionIdx`.
 * Orders and positions both do; fills do not, so there is nothing honest to put here.
 */
export function toExecution(
  row: BybitExecutionRow,
  category: BybitCategory,
  symbols: BybitSymbolTable,
): Execution | null {
  const externalId = row.execId;
  const side = sideOf(row.side);
  const executedAt = isoFromMs(row.execTime);
  const price = num(row.execPrice);
  const quantity = num(row.execQty);
  // A row missing any of these five cannot be stored as a fill without guessing at the
  // missing one. The caller drops it and logs a count rather than writing a broken row.
  if (!externalId || !row.symbol || !side || !executedAt || price === null || quantity === null) {
    return null;
  }

  const fee = num(row.execFee);
  return {
    ...symbolRefOf(row.symbol, category, symbols),
    externalId,
    orderExternalId: row.orderId ?? null,
    positionExternalId: null,
    side,
    quantity: Math.abs(quantity),
    price,
    quoteQuantity: num(row.execValue),
    fee: fee === null ? 0 : -fee,
    // Bybit leaves `feeCurrency` empty on a zero-fee fill. `Execution.feeCurrency` is a
    // plain string, so "" is the honest value there rather than a guessed asset.
    feeCurrency: row.feeCurrency ?? "",
    liquidity: liquidityOf(row.isMaker),
    realisedPnl: null,
    executedAt,
    raw: row,
  };
}

/** `isMaker` is a real boolean on V5, and absent only on payload shapes we have not seen. */
const liquidityOf = (isMaker: boolean | undefined): Liquidity =>
  isMaker === true ? "maker" : isMaker === false ? "taker" : "unknown";

/* ------------------------------------------------------------------ */
/* Orders — GET /v5/order/history and GET /v5/order/realtime           */
/* ------------------------------------------------------------------ */

/** One row of `result.list`. The two order endpoints return the same row shape. */
export interface BybitOrderRow {
  orderId?: string;
  orderLinkId?: string;
  symbol?: string;
  side?: string;
  orderType?: string;
  stopOrderType?: string;
  orderStatus?: string;
  price?: string;
  qty?: string;
  avgPrice?: string;
  cumExecQty?: string;
  triggerPrice?: string;
  timeInForce?: string;
  reduceOnly?: boolean;
  positionIdx?: number;
  createdTime?: string;
  updatedTime?: string;
  [key: string]: unknown;
}

/**
 * `orderStatus` → our status. Bybit's values, verbatim from the V5 enum page.
 *
 * `PartiallyFilledCanceled` maps to `cancelled` and not to `partiallyFilled`, because it
 * is a terminal state: the order is gone and part of it filled. Reporting it as
 * `partiallyFilled` would show a working order that no longer exists, which is the
 * question a trader asks when they are wondering why they only got half a position.
 *
 * `Untriggered` is a conditional order waiting on its trigger — genuinely `pending`
 * rather than `open`, since it is not on the book. `Deactivated` is a conditional order
 * that will now never trigger, which is `cancelled` in effect if not in Bybit's wording.
 */
const ORDER_STATUS: Record<string, OrderStatus> = {
  New: "open",
  PartiallyFilled: "partiallyFilled",
  Filled: "filled",
  Cancelled: "cancelled",
  PartiallyFilledCanceled: "cancelled",
  Deactivated: "cancelled",
  Rejected: "rejected",
  Untriggered: "pending",
  Triggered: "open",
};

/**
 * `orderType` plus `stopOrderType` → our type.
 *
 * Bybit splits what we carry in one field across two: `orderType` is only ever `Market`,
 * `Limit` or `UNKNOWN`, and whether the order was conditional lives in `stopOrderType`
 * (`Stop`, `TakeProfit`, `StopLoss`, `TrailingStop`, `PartialTakeProfit`, and more). The
 * pair has to be read together — an order with `orderType: "Limit"` and
 * `stopOrderType: "Stop"` is a stop-limit, and reporting it as a plain limit would tell
 * the trader their stop was resting on the book.
 */
const orderTypeOf = (row: BybitOrderRow): OrderType => {
  const limit = row.orderType === "Limit";
  const stop = row.stopOrderType ?? "";
  if (stop === "" || stop === "UNKNOWN")
    return limit ? "limit" : row.orderType === "Market" ? "market" : "other";
  if (stop === "TrailingStop") return "trailingStop";
  if (stop.includes("TakeProfit")) return limit ? "takeProfitLimit" : "takeProfit";
  if (stop === "Stop" || stop.includes("StopLoss")) return limit ? "stopLimit" : "stop";
  // A conditional kind we have not seen. `other` keeps `raw.stopOrderType` as the record
  // rather than flattening an unfamiliar conditional onto a type it is not.
  return "other";
};

/** `PostOnly` is Bybit's name for what the normalised model calls `GTX`. */
const TIME_IN_FORCE: Record<string, TimeInForce> = {
  GTC: "GTC",
  IOC: "IOC",
  FOK: "FOK",
  PostOnly: "GTX",
};

/**
 * `positionIdx` → which side of a hedge-mode book the order acts on.
 *
 * Bybit documents `0` as one-way mode, `1` as the buy side of a hedge and `2` as the
 * sell side. One-way mode has no position side, so it is null rather than being
 * defaulted to `long` — an order in one-way mode is not a long-side order, it is an
 * order on an account that has no sides.
 */
const positionSideOf = (positionIdx: number | undefined): PositionSide | null =>
  positionIdx === 1 ? "long" : positionIdx === 2 ? "short" : null;

/**
 * One order → `Order`.
 *
 * `postOnly` is derived from `timeInForce === "PostOnly"` rather than left null, because
 * that is the only way Bybit expresses it and the derivation is exact. `reduceOnly` is
 * taken from the flag when Bybit sends one and left null when it does not, which is not
 * the same as false: a spot order has no such concept, and rendering "reduce only: no"
 * on it would be an answer to a question that was never asked.
 */
export function toOrder(
  row: BybitOrderRow,
  category: BybitCategory,
  symbols: BybitSymbolTable,
): Order | null {
  const externalId = row.orderId;
  const side = sideOf(row.side);
  const placedAt = isoFromMs(row.createdTime);
  const quantity = num(row.qty);
  if (!externalId || !row.symbol || !side || !placedAt || quantity === null) return null;

  const tif = row.timeInForce ?? "";
  return {
    ...symbolRefOf(row.symbol, category, symbols),
    externalId,
    // Bybit echoes `""` rather than omitting the field when the client supplied no id.
    clientOrderId: row.orderLinkId || null,
    side,
    type: orderTypeOf(row),
    status: ORDER_STATUS[row.orderStatus ?? ""] ?? "unknown",
    quantity: Math.abs(quantity),
    // `cumExecQty` is the filled amount. Absent means untouched, which is zero filled —
    // the one place a default is right, because Bybit omits it only on a new order.
    filledQuantity: Math.abs(numOr(row.cumExecQty, 0)),
    // `"0"` is Bybit's price on a market order, and a market order has no limit price.
    price: num(row.price) || null,
    averagePrice: num(row.avgPrice) || null,
    stopPrice: num(row.triggerPrice) || null,
    timeInForce: TIME_IN_FORCE[tif] ?? "unknown",
    reduceOnly: typeof row.reduceOnly === "boolean" ? row.reduceOnly : null,
    postOnly: tif === "" ? null : tif === "PostOnly",
    positionSide: positionSideOf(row.positionIdx),
    placedAt,
    updatedAt: isoFromMs(row.updatedTime) ?? null,
    raw: row,
  };
}

/* ------------------------------------------------------------------ */
/* Positions — GET /v5/position/list                                   */
/* ------------------------------------------------------------------ */

/** One row of `result.list` from `GET /v5/position/list`. */
export interface BybitPositionRow {
  positionIdx?: number;
  symbol?: string;
  side?: string;
  size?: string;
  avgPrice?: string;
  markPrice?: string;
  liqPrice?: string;
  leverage?: string;
  positionIM?: string;
  unrealisedPnl?: string;
  curRealisedPnl?: string;
  cumRealisedPnl?: string;
  positionStatus?: string;
  createdTime?: string;
  updatedTime?: string;
  openTime?: string;
  seq?: number;
  [key: string]: unknown;
}

/**
 * One position → `Position`, or null when the row is a flat placeholder.
 *
 * BYBIT RETURNS ROWS FOR POSITIONS THAT DO NOT EXIST
 * The V5 docs state that passing `symbol` returns data "regardless of having position or
 * not", and in hedge mode both sides are listed whether or not either is open. Those rows
 * arrive with `size: "0"` and `side: ""`. Storing them would show the trader a flat
 * position on every symbol they have ever touched, so they are dropped here — which is
 * also why an unmappable `side` is a null return rather than a defaulted `long`.
 *
 * `marginMode` is `"unknown"` on every row, and that is a confirmed absence rather than
 * an oversight. The per-position `tradeMode` field that used to carry it is documented as
 * deprecated and "always `0`" on the unified account, and the account-wide margin mode
 * lives on a different endpoint this adapter does not read. Reporting `"cross"` because
 * it is the common case would be a guess about the trader's own risk settings.
 */
export function toPosition(
  row: BybitPositionRow,
  category: BybitCategory,
  symbols: BybitSymbolTable,
): Position | null {
  const quantity = num(row.size);
  const side = sideOf(row.side);
  if (!row.symbol || side === null || quantity === null || quantity === 0) return null;

  return {
    ...symbolRefOf(row.symbol, category, symbols),
    // Bybit identifies a position by (symbol, positionIdx) rather than by an opaque id.
    // `positionIdx` alone is not unique across symbols, so it is not passed off as one;
    // the persistence key falls back to symbol and side when this is null.
    externalId: null,
    side: side === "buy" ? "long" : "short",
    quantity: Math.abs(quantity),
    entryPrice: num(row.avgPrice),
    markPrice: num(row.markPrice),
    // `""` on a position with no liquidation price, which `num()` already turns to null.
    liquidationPrice: num(row.liqPrice),
    unrealisedPnl: num(row.unrealisedPnl),
    // `cumRealisedPnl` is the lifetime figure for this position; `curRealisedPnl` covers
    // the current holding only. The lifetime one is what a trader means by "how did this
    // position do", so it is preferred and the other stays available in `raw`.
    realisedPnl: num(row.cumRealisedPnl) ?? num(row.curRealisedPnl),
    leverage: num(row.leverage),
    marginMode: "unknown",
    margin: num(row.positionIM),
    // `openTime` is when the current holding was opened; `createdTime` is when the row
    // first appeared. The former is what answers "how long have I held this".
    openedAt: isoFromMs(row.openTime) ?? isoFromMs(row.createdTime) ?? null,
    updatedAt: isoFromMs(row.updatedTime) ?? null,
    raw: row,
  };
}

/* ------------------------------------------------------------------ */
/* Balances — GET /v5/account/wallet-balance                           */
/* ------------------------------------------------------------------ */

/** One entry of `result.list[].coin` from `GET /v5/account/wallet-balance`. */
export interface BybitCoinRow {
  coin?: string;
  equity?: string;
  usdValue?: string;
  walletBalance?: string;
  locked?: string;
  borrowAmount?: string;
  accruedInterest?: string;
  totalOrderIM?: string;
  totalPositionIM?: string;
  unrealisedPnl?: string;
  cumRealisedPnl?: string;
  /** Documented as deprecated: "there is no Spot wallet any more". */
  free?: string;
  /** Documented as deprecated for `accountType=UNIFIED` since 9 Jan 2025. */
  availableToWithdraw?: string;
  [key: string]: unknown;
}

/** `result.list[]` from `GET /v5/account/wallet-balance` — the account-wide totals. */
export interface BybitWalletRow {
  accountType?: string;
  totalEquity?: string;
  totalWalletBalance?: string;
  totalMarginBalance?: string;
  totalAvailableBalance?: string;
  totalPerpUPL?: string;
  totalInitialMargin?: string;
  totalMaintenanceMargin?: string;
  coin?: BybitCoinRow[];
  [key: string]: unknown;
}

/**
 * One coin → `Balance`.
 *
 * `total` is `walletBalance` as Bybit reports it and is never computed, per the note on
 * `Balance` in `core/types.ts`: on a unified account the wallet total includes collateral
 * and interest effects that appear in neither component, so `free + locked` disagrees
 * with the figure on Bybit's own screen — where the trader would be right and we would be
 * wrong.
 *
 * `free` IS THE ONE DERIVED NUMBER IN THIS FILE, AND ONLY BECAUSE BYBIT REMOVED IT
 * Both fields that used to carry it are documented as deprecated on the unified account:
 * `free` because "there is no Spot wallet any more", and `availableToWithdraw` as of
 * 9 January 2025. So the preferred value is whichever of them Bybit still populates, and
 * the subtraction is the fallback. It is floored at zero because a unified account can
 * have `locked` exceed `walletBalance` while unrealised profit covers the difference, and
 * a negative "available" figure reads as a bug rather than as leverage.
 */
export function toBalance(row: BybitCoinRow): Balance | null {
  const asset = row.coin;
  if (!asset) return null;
  const total = numOr(row.walletBalance, 0);
  const locked = numOr(row.locked, 0);
  const reported = num(row.availableToWithdraw) ?? num(row.free);
  return {
    asset: asset.toUpperCase(),
    free: reported ?? Math.max(0, total - locked),
    locked,
    total,
    raw: row,
  };
}

/* ------------------------------------------------------------------ */
/* Transactions — GET /v5/account/transaction-log                      */
/* ------------------------------------------------------------------ */

/** One row of `result.list` from `GET /v5/account/transaction-log`. */
export interface BybitTransactionRow {
  id?: string;
  symbol?: string;
  category?: string;
  side?: string;
  transactionTime?: string;
  type?: string;
  transSubType?: string;
  qty?: string;
  size?: string;
  currency?: string;
  tradePrice?: string;
  funding?: string;
  fee?: string;
  /** The gross cash movement, before the fee. */
  cashFlow?: string;
  /** The net effect on the wallet — what `cashBalance` moved by. */
  change?: string;
  cashBalance?: string;
  feeRate?: string;
  tradeId?: string;
  orderId?: string;
  orderLinkId?: string;
  [key: string]: unknown;
}

/**
 * The `type` values this adapter classifies, from the V5 `typeuta-translog` enum.
 *
 * The enum has 104 members and most of them are Earn, staking, loan and pre-market
 * products FortaFlow does not model. Everything not listed here becomes `adjustment`
 * carrying Bybit's own word for it in `description`, which is what `core/types.ts`
 * prescribes: "Anything a provider reports that does not fit is `adjustment` with the
 * provider's own wording in `description` — never dropped, because a movement missing
 * from the ledger is a balance that will not reconcile and no way to find out why."
 */
const TRANSFER_TYPES = new Set([
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "BONUS_TRANSFER_IN",
  "BONUS_TRANSFER_OUT",
  "PEF_TRANSFER_IN",
  "PEF_TRANSFER_OUT",
]);

const INTEREST_TYPES = new Set([
  "INTEREST",
  "INTEREST_REPAYMENT_INS_LOAN",
  "AUTO_INTEREST_REPAYMENT_INS_LOAN",
]);

/** Forced or scheduled closes: each has a symbol and a cash result attributed to it. */
const REALISED_TYPES = new Set(["LIQUIDATION", "ADL", "DELIVERY"]);

/**
 * `TRADE` rows are deliberately not mapped, and the caller filters them out.
 *
 * A `TRADE` row in the transaction log is the ledger counterpart of a fill this adapter
 * already stores from `/v5/execution/list` — same `tradeId`, same fee, same cash movement.
 * Writing both would double-count every trade the account has ever made, which is the one
 * error in this file that a trader would notice as their P&L being exactly twice what it
 * should be. Executions are the record; the ledger carries what executions cannot.
 *
 * Exported so the decision is testable and so nobody has to rediscover it.
 */
export const isDoubleCountedType = (type: string | undefined): boolean => type === "TRADE";

/**
 * One ledger row → `Transaction`.
 *
 * `amount` is `change`, which Bybit documents as the net effect on the wallet and which is
 * therefore already signed the way `TransactionBase.amount` requires: negative when value
 * left the trader. `cashFlow` is the gross movement before the fee and stays in `raw` —
 * using it would understate every cost in the ledger by exactly the fee.
 *
 * `status` is `"completed"` on every row without exception, because the transaction log is
 * a record of what has already settled; Bybit has no pending state here. That is a claim
 * about the endpoint rather than a default, which is why it is not `"unknown"`.
 */
export function toTransaction(
  row: BybitTransactionRow,
  symbols: BybitSymbolTable,
): Transaction | null {
  const externalId = row.id;
  const occurredAt = isoFromMs(row.transactionTime);
  const amount = num(row.change);
  if (!externalId || !occurredAt || amount === null) return null;

  const type = row.type ?? "";
  const base = {
    externalId,
    amount,
    asset: (row.currency ?? "").toUpperCase(),
    occurredAt,
    status: "completed" as const,
    description: type,
    raw: row,
  };

  // `category` on a ledger row is Bybit's own spelling of the product, so it is trusted
  // when it is one we read and the row is treated as symbol-less when it is not — an
  // option or a spot-margin row must not be parsed against the linear instrument table.
  const category = asCategory(row.category);
  const ref = row.symbol && category ? symbolRefOf(row.symbol, category, symbols) : undefined;

  if (TRANSFER_TYPES.has(type)) {
    // Bybit's log says a transfer happened and not between which wallets, so both ends
    // are null rather than filled in with a guess at "FUND" or "UNIFIED".
    return { ...base, kind: "transfer", fromAccount: null, toAccount: null };
  }
  if (INTEREST_TYPES.has(type)) {
    return {
      ...base,
      kind: "interest",
      providerSymbol: ref?.providerSymbol ?? null,
      symbol: ref?.symbol ?? null,
    };
  }
  if (type === "FEE_REFUND") return { ...base, kind: "rebate" };
  if (type === "SETTLEMENT" && ref) {
    // The perpetual funding settlement. `fundingRate` is null because the rate is not a
    // field on this payload — `feeRate` is present but is documented as the trading fee
    // rate, and reusing it as a funding rate would put a wrong percentage on the card.
    return {
      ...base,
      kind: "funding",
      providerSymbol: ref.providerSymbol,
      symbol: ref.symbol,
      fundingRate: null,
    };
  }
  if (REALISED_TYPES.has(type) && ref) {
    return {
      ...base,
      kind: "realisedPnl",
      providerSymbol: ref.providerSymbol,
      symbol: ref.symbol,
      positionExternalId: null,
    };
  }
  return { ...base, kind: "adjustment" };
}

/** A ledger row's `category` string, narrowed to the three this adapter reads. */
export const asCategory = (value: string | undefined): BybitCategory | undefined =>
  value === "spot" || value === "linear" || value === "inverse" ? value : undefined;
