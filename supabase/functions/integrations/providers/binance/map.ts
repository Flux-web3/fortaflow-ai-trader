/**
 * Binance payloads → FortaFlow's normalised rows.
 *
 * Pure functions, no transport, no clock. Everything here can be exercised against a
 * captured payload, which is the point: the mapping is where the money is, and it is
 * the one layer that can be wrong in a way nobody notices until a trader's P&L
 * disagrees with their exchange statement.
 *
 * THE CONVENTIONS THIS FILE ENFORCES
 *  - `quantity` is always positive; direction lives in `side`. Binance signs
 *    `positionAmt` negative for a short, and letting that through would mean every
 *    consumer has to know which provider produced the row.
 *  - `fee` is signed negative when it cost the trader. Binance reports `commission`
 *    as a positive magnitude, so it is negated here; a rebate arriving as a negative
 *    commission therefore becomes a positive fee, which is exactly the behaviour the
 *    signed field was chosen for.
 *  - `income` from the futures ledger is already signed and is NOT negated.
 *  - Every row keeps the provider's object in `raw`.
 */

import type {
  AccountSnapshot,
  Balance,
  Execution,
  KeyPermissions,
  Liquidity,
  MarginMode,
  Order,
  OrderStatus,
  OrderType,
  Position,
  PositionSide,
  Side,
  SymbolParts,
  TimeInForce,
  Transaction,
  TransactionKind,
  TransactionStatus,
} from "../../core/types.ts";
import type {
  ApiRestrictions,
  CoinmPositionRisk,
  DepositRecord,
  FuturesAccount,
  FuturesBalance,
  FuturesOrder,
  FuturesTrade,
  IncomeRecord,
  SpotOrder,
  SpotTrade,
  SymbolConfig,
  UsdmPositionRisk,
  WithdrawRecord,
} from "./payloads.ts";
import type { BinanceSegment } from "./symbols.ts";

/** How the caller supplies symbol classification without importing the whole table. */
export interface SymbolResolver {
  parse(symbol: string, segment: BinanceSegment): SymbolParts;
}

/**
 * A decimal string → number, or null when the provider sent nothing usable.
 *
 * `Number("")` is 0 and `Number(undefined)` is NaN, and both would be recorded as a
 * real zero price. Null instead, so a missing figure stays missing.
 */
export const num = (value: string | number | undefined | null): number | null => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** The same, for a field that must have a value; falls back to zero. */
export const numOr0 = (value: string | number | undefined | null): number => num(value) ?? 0;

/** Epoch milliseconds → ISO. */
export const isoFromMs = (epochMs: number | undefined | null): string =>
  new Date(epochMs ?? 0).toISOString();

/**
 * Binance's two timestamp dialects, in one place.
 *
 * The wallet endpoints disagree with each other: deposits report `insertTime` as
 * epoch milliseconds and withdrawals report `applyTime` as `"2019-10-12 11:12:02"`,
 * UTC but with nothing in the string that says so. `new Date("2019-10-12 11:12:02")`
 * is parsed as *local* time by V8, so on a host at UTC+2 every withdrawal in the
 * ledger would be stamped two hours early — and it would still look plausible.
 */
export function isoFromBinanceTime(value: string | number | undefined | null): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return new Date(value).toISOString();
  if (/^\d+$/.test(value)) return new Date(Number(value)).toISOString();
  const spaced = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?$/.exec(value);
  if (spaced) return new Date(`${spaced[1]}T${spaced[2]}${spaced[3] ?? ""}Z`).toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/* ---------------------------------------------------------------- */
/* Enums                                                             */
/* ---------------------------------------------------------------- */

const SIDE: Record<string, Side> = { BUY: "buy", SELL: "sell" };

/**
 * Binance's order statuses, including the three only futures ever sends.
 *
 * `EXPIRED_IN_MATCH` is what a self-trade-prevention rejection is called and it is an
 * expiry rather than a rejection in Binance's own accounting, so it maps to
 * `expired`. Anything unrecognised becomes `unknown` rather than a guess, because
 * inferring `filled` from a non-zero fill would mislabel the partially filled order
 * that was then cancelled — the exact case a trader asks about.
 */
const ORDER_STATUS: Record<string, OrderStatus> = {
  NEW: "open",
  PARTIALLY_FILLED: "partiallyFilled",
  FILLED: "filled",
  CANCELED: "cancelled",
  PENDING_CANCEL: "cancelled",
  REJECTED: "rejected",
  EXPIRED: "expired",
  EXPIRED_IN_MATCH: "expired",
  NEW_INSURANCE: "unknown",
  NEW_ADL: "unknown",
};

/**
 * Order types across the three surfaces.
 *
 * Spot says `STOP_LOSS`/`STOP_LOSS_LIMIT` and futures says `STOP_MARKET`/`STOP`, and
 * `STOP` on futures is the *limit* variant — a stop with a price — which is the
 * reverse of what the name suggests. Mapping it to `stop` would report a market stop
 * where the trader placed a stop-limit.
 */
const ORDER_TYPE: Record<string, OrderType> = {
  MARKET: "market",
  LIMIT: "limit",
  LIMIT_MAKER: "limit",
  STOP_LOSS: "stop",
  STOP_MARKET: "stop",
  STOP: "stopLimit",
  STOP_LOSS_LIMIT: "stopLimit",
  TAKE_PROFIT_MARKET: "takeProfit",
  TAKE_PROFIT: "takeProfit",
  TAKE_PROFIT_LIMIT: "takeProfitLimit",
  TRAILING_STOP_MARKET: "trailingStop",
};

/**
 * Time in force. `GTX` is Binance's name for post-only and `GTE_GTC` appears on some
 * conditional futures orders as a synonym for GTC. An unrecognised value becomes
 * `unknown` rather than defaulting to GTC, because "good till cancelled" is a claim
 * about how long the order lived.
 */
const TIME_IN_FORCE: Record<string, TimeInForce> = {
  GTC: "GTC",
  IOC: "IOC",
  FOK: "FOK",
  GTX: "GTX",
  GTD: "GTD",
  GTE_GTC: "GTC",
};

export const toSide = (value: string | undefined): Side => SIDE[value ?? ""] ?? "buy";

export const toOrderStatus = (value: string | undefined): OrderStatus =>
  ORDER_STATUS[value ?? ""] ?? "unknown";

export const toOrderType = (value: string | undefined): OrderType =>
  ORDER_TYPE[value ?? ""] ?? "other";

export const toTimeInForce = (value: string | undefined): TimeInForce =>
  TIME_IN_FORCE[value ?? ""] ?? "unknown";

const liquidityOf = (maker: boolean | undefined): Liquidity =>
  maker === undefined ? "unknown" : maker ? "maker" : "taker";

/* ---------------------------------------------------------------- */
/* Executions                                                        */
/* ---------------------------------------------------------------- */

const symbolRefOf = (symbol: string, segment: BinanceSegment, symbols: SymbolResolver) => {
  const parts = symbols.parse(symbol, segment);
  return {
    providerSymbol: symbol,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
  };
};

/**
 * One spot fill.
 *
 * The side is `isBuyer` because `/api/v3/myTrades` has no side field — it describes
 * the trade from the account's point of view and leaves the caller to work out which
 * way round that was. `positionExternalId` is null and always will be: spot has no
 * positions, and inventing one from the symbol would make the reconciler compare a
 * position that does not exist.
 *
 * The fee is negated. Binance reports `commission: "10.1"` meaning ten point one was
 * taken, and `feeCurrency` is genuinely often not the quote asset — a BNB-discounted
 * fill on BTCUSDT charges in BNB — so summing fees without grouping by currency
 * produces a number that means nothing.
 */
export function toSpotExecution(trade: SpotTrade, symbols: SymbolResolver): Execution {
  return {
    ...symbolRefOf(trade.symbol, "spot", symbols),
    externalId: String(trade.id),
    orderExternalId: trade.orderId === undefined ? null : String(trade.orderId),
    positionExternalId: null,
    side: trade.isBuyer ? "buy" : "sell",
    quantity: numOr0(trade.qty),
    price: numOr0(trade.price),
    quoteQuantity: num(trade.quoteQty),
    fee: -numOr0(trade.commission),
    feeCurrency: trade.commissionAsset ?? "",
    liquidity: liquidityOf(trade.isMaker),
    realisedPnl: null,
    executedAt: isoFromMs(trade.time),
    raw: trade,
  };
}

/**
 * One futures fill, USD-M or COIN-M.
 *
 * `quantity` is what the exchange calls `qty`, which on COIN-M is a count of
 * contracts and not an amount of coin. It is deliberately not converted to coin using
 * `contractSize`: the order was placed in contracts, the exchange's own statement
 * shows contracts, and `baseQty` is preserved in `raw` for anyone who needs the coin
 * figure. Silently multiplying would make our number disagree with Binance's screen.
 */
export function toFuturesExecution(
  trade: FuturesTrade,
  segment: BinanceSegment,
  symbols: SymbolResolver,
): Execution {
  return {
    ...symbolRefOf(trade.symbol, segment, symbols),
    externalId: String(trade.id),
    orderExternalId: trade.orderId === undefined ? null : String(trade.orderId),
    // Binance has no per-position id on futures: a position is (symbol, positionSide).
    positionExternalId: null,
    side: toSide(trade.side),
    quantity: numOr0(trade.qty),
    price: numOr0(trade.price),
    quoteQuantity: num(trade.quoteQty),
    fee: -numOr0(trade.commission),
    feeCurrency: trade.commissionAsset ?? "",
    liquidity: liquidityOf(trade.maker),
    realisedPnl: num(trade.realizedPnl),
    executedAt: isoFromMs(trade.time),
    raw: trade,
  };
}

/* ---------------------------------------------------------------- */
/* Orders                                                            */
/* ---------------------------------------------------------------- */

/**
 * The average fill price, or null when it cannot be known.
 *
 * Binance's own docs warn that `cummulativeQuoteQty` is sometimes negative on
 * historical spot orders, meaning "we no longer have this figure". Dividing by
 * `executedQty` anyway yields a negative price, which is not a price.
 */
const averageOf = (quoteQty: string | undefined, filled: number): number | null => {
  const quote = num(quoteQty);
  if (quote === null || quote <= 0 || filled <= 0) return null;
  return quote / filled;
};

/** One spot order. */
export function toSpotOrder(order: SpotOrder, symbols: SymbolResolver): Order {
  const filled = numOr0(order.executedQty);
  const price = num(order.price);
  return {
    ...symbolRefOf(order.symbol, "spot", symbols),
    externalId: String(order.orderId),
    clientOrderId: order.clientOrderId ?? null,
    side: toSide(order.side),
    type: toOrderType(order.type),
    status: toOrderStatus(order.status),
    quantity: numOr0(order.origQty),
    filledQuantity: filled,
    // Binance sends `"0.00000000"` rather than omitting the price on a market order.
    price: price === 0 ? null : price,
    averagePrice: averageOf(order.cummulativeQuoteQty, filled),
    stopPrice: num(order.stopPrice) || null,
    timeInForce: toTimeInForce(order.timeInForce),
    // Spot exposes neither flag. Null rather than false, so the UI can stay silent
    // instead of asserting that a post-only order was not post-only.
    reduceOnly: null,
    postOnly: order.type === "LIMIT_MAKER" ? true : null,
    positionSide: null,
    placedAt: isoFromMs(order.time),
    updatedAt: order.updateTime ? isoFromMs(order.updateTime) : null,
    raw: order,
  };
}

/** One futures order, USD-M or COIN-M. */
export function toFuturesOrder(
  order: FuturesOrder,
  segment: BinanceSegment,
  symbols: SymbolResolver,
): Order {
  const price = num(order.price);
  const average = num(order.avgPrice);
  return {
    ...symbolRefOf(order.symbol, segment, symbols),
    externalId: String(order.orderId),
    clientOrderId: order.clientOrderId ?? null,
    side: toSide(order.side),
    // `origType` is the type as placed; `type` can have been rewritten by the exchange
    // when a stop triggered. The trader's intent is the one worth recording.
    type: toOrderType(order.origType ?? order.type),
    status: toOrderStatus(order.status),
    quantity: numOr0(order.origQty),
    filledQuantity: numOr0(order.executedQty),
    price: price === 0 ? null : price,
    // Futures gives the average directly, so there is nothing to divide.
    averagePrice: average === 0 ? null : average,
    stopPrice: num(order.stopPrice) || null,
    timeInForce: toTimeInForce(order.timeInForce),
    reduceOnly: order.reduceOnly ?? null,
    postOnly: order.timeInForce === "GTX" ? true : null,
    positionSide:
      order.positionSide === "LONG" ? "long" : order.positionSide === "SHORT" ? "short" : null,
    placedAt: isoFromMs(order.time),
    updatedAt: order.updateTime ? isoFromMs(order.updateTime) : null,
    raw: order,
  };
}

/* ---------------------------------------------------------------- */
/* Positions                                                         */
/* ---------------------------------------------------------------- */

/**
 * Which way round the position is.
 *
 * In hedge mode Binance names the side (`LONG`/`SHORT`); in one-way mode it says
 * `BOTH` and the direction is only in the sign of `positionAmt`. Both cases have to
 * work, because one-way is the default and hedge is what an experienced futures
 * trader turns on.
 */
const positionSideOf = (positionSide: string | undefined, amount: number): PositionSide => {
  if (positionSide === "LONG") return "long";
  if (positionSide === "SHORT") return "short";
  return amount < 0 ? "short" : "long";
};

/**
 * `marginType` in any of the spellings Binance uses for it.
 *
 * USD-M's `symbolConfig` says `CROSSED`, COIN-M's `positionRisk` says `cross`, and
 * the retired `/fapi/v2/positionRisk` said `cross` too. Comparing against one of the
 * three is how a cross position ends up displayed as isolated.
 */
export const toMarginMode = (value: string | undefined): MarginMode => {
  const normalised = (value ?? "").toLowerCase();
  if (normalised === "crossed" || normalised === "cross") return "cross";
  if (normalised === "isolated") return "isolated";
  return "unknown";
};

/** True when the row describes exposure rather than a flat symbol. */
export const hasExposure = (row: { positionAmt: string }): boolean => numOr0(row.positionAmt) !== 0;

/**
 * A USD-M position, plus the configuration V3 no longer returns.
 *
 * `config` is optional and its absence is expressed as `null` leverage rather than as
 * `1`. A fabricated leverage of 1 would understate the risk on a 20x position, and
 * that is a number a trader would act on.
 */
export function toUsdmPosition(
  row: UsdmPositionRisk,
  config: SymbolConfig | undefined,
  symbols: SymbolResolver,
): Position {
  const amount = numOr0(row.positionAmt);
  const isolated = num(row.isolatedMargin) ?? 0;
  return {
    ...symbolRefOf(row.symbol, "usdm", symbols),
    externalId: null,
    side: positionSideOf(row.positionSide, amount),
    quantity: Math.abs(amount),
    entryPrice: num(row.entryPrice),
    markPrice: num(row.markPrice),
    // Binance sends `"0"` where a cross position has no per-symbol liquidation price.
    liquidationPrice: num(row.liquidationPrice) || null,
    unrealisedPnl: num(row.unRealizedProfit),
    // No endpoint attributes realised P&L to an open position. It is derived from the
    // execution and income history instead, where the figures are Binance's own.
    realisedPnl: null,
    leverage: config?.leverage ?? null,
    marginMode: toMarginMode(config?.marginType),
    // `initialMargin` is what the position holds on cross; on isolated the committed
    // amount is the isolated margin itself.
    margin: isolated > 0 ? isolated : num(row.initialMargin),
    // Binance reports no open time for a futures position.
    openedAt: null,
    updatedAt: row.updateTime ? isoFromMs(row.updateTime) : null,
    raw: row,
  };
}

/**
 * A COIN-M position. Same shape, different source for the same two fields: this
 * endpoint was never split, so `leverage` and `marginType` are inline and no second
 * call is needed. `quantity` stays in contracts, as `toFuturesExecution` explains.
 */
export function toCoinmPosition(row: CoinmPositionRisk, symbols: SymbolResolver): Position {
  const amount = numOr0(row.positionAmt);
  const isolated = num(row.isolatedMargin) ?? 0;
  return {
    ...symbolRefOf(row.symbol, "coinm", symbols),
    externalId: null,
    side: positionSideOf(row.positionSide, amount),
    quantity: Math.abs(amount),
    entryPrice: num(row.entryPrice),
    markPrice: num(row.markPrice),
    liquidationPrice: num(row.liquidationPrice) || null,
    unrealisedPnl: num(row.unRealizedProfit),
    realisedPnl: null,
    leverage: num(row.leverage),
    marginMode: toMarginMode(row.marginType),
    margin: isolated > 0 ? isolated : null,
    openedAt: null,
    updatedAt: row.updateTime ? isoFromMs(row.updateTime) : null,
    raw: row,
  };
}

/* ---------------------------------------------------------------- */
/* Balances and the account snapshot                                 */
/* ---------------------------------------------------------------- */

/**
 * One spot asset.
 *
 * `total` is the one place in this file a figure is computed rather than read, and
 * only because Binance does not report it: `/api/v3/account` gives `free` and
 * `locked` and nothing else. The sum is exact — both are decimal strings of the same
 * asset — unlike the futures case below, where the equivalent arithmetic would be
 * wrong.
 */
export function toSpotBalance(row: { asset: string; free: string; locked: string }): Balance {
  const free = numOr0(row.free);
  const locked = numOr0(row.locked);
  return {
    asset: row.asset.toUpperCase(),
    free,
    locked,
    total: free + locked,
    raw: row,
  };
}

/**
 * One futures margin asset, USD-M or COIN-M.
 *
 * `balance` is the wallet balance and is used as `total`, because it is the figure
 * Binance itself calls the balance. `free` is `availableBalance`, which on a cross
 * account already includes unrealised profit — so it can legitimately exceed the
 * wallet balance, and `locked` is clamped at zero rather than being allowed to go
 * negative. A negative locked amount would look like a data error to anyone reading
 * the row, when in fact it means the trader is up on an open position.
 *
 * `maxWithdrawAmount` (USD-M) and `withdrawAvailable` (COIN-M) are the same figure
 * under two names and neither is used here: withdrawability is not a balance, and
 * FortaFlow has no business tracking it.
 */
export function toFuturesBalance(row: FuturesBalance): Balance {
  const total = numOr0(row.balance);
  const free = num(row.availableBalance) ?? total;
  return {
    asset: row.asset.toUpperCase(),
    free,
    locked: Math.max(0, total - free),
    total,
    raw: row,
  };
}

/**
 * The USD-M account as one figure set.
 *
 * USD-M is the only one of Binance's three surfaces that reports account-level
 * totals, and it can because everything on it is valued in USD: `totalWalletBalance`
 * and `totalMarginBalance` are single numbers regardless of which margin assets are
 * held. Spot has no account currency to total in, and COIN-M's `/dapi/v1/account`
 * deliberately publishes no totals at all — you cannot add BTC to ETH — which is why
 * the adapter refuses a snapshot for both rather than inventing one.
 *
 * `equity` is `totalMarginBalance` (wallet + unrealised), not `totalWalletBalance`.
 * The distinction is the whole point of the field: a trader 5% down on an open
 * position has an equity below their balance, and reporting the two as equal makes
 * every open-position drawdown invisible.
 */
export function toUsdmAccountSnapshot(
  account: FuturesAccount,
  observedAt: string,
  currency = "USDT",
): AccountSnapshot {
  return {
    providerName: "Binance USD-M Futures",
    currency,
    balance: num(account.totalWalletBalance),
    equity: num(account.totalMarginBalance),
    // Account-wide leverage is not a Binance concept: leverage is per symbol, and
    // `feeTier` is a VIP fee level rather than a multiplier.
    leverage: null,
    marginUsed: num(account.totalInitialMargin),
    marginFree: num(account.availableBalance),
    unrealisedPnl: num(account.totalUnrealizedProfit),
    observedAt,
    raw: account,
  };
}

/* ---------------------------------------------------------------- */
/* Transactions: deposits and withdrawals                            */
/* ---------------------------------------------------------------- */

/**
 * Deposit status codes.
 *
 * `6` is "credited but cannot withdraw" — the coins are in the balance and only
 * withdrawal is held, so it is `completed` for our purposes: treating it as pending
 * would leave the ledger short of a deposit the trader can already trade with.
 */
const DEPOSIT_STATUS: Record<number, TransactionStatus> = {
  0: "pending",
  1: "completed",
  6: "completed",
  7: "failed",
  8: "pending",
};

/** Withdrawal status codes: 0 email sent, 2 awaiting approval, 4 processing. */
const WITHDRAW_STATUS: Record<number, TransactionStatus> = {
  0: "pending",
  1: "cancelled",
  2: "pending",
  3: "failed",
  4: "pending",
  5: "failed",
  6: "completed",
};

const statusOf = (
  table: Record<number, TransactionStatus>,
  code: number | undefined,
): TransactionStatus => (code === undefined ? "unknown" : (table[code] ?? "unknown"));

/**
 * A crypto deposit.
 *
 * `id` is absent on older records, so the fallback identity is the transaction hash
 * and then the (time, coin, amount) triple. That fallback matters more than it looks:
 * `externalId` is half the upsert key, and a deposit whose id changes between syncs is
 * a deposit that appears twice in the trader's ledger.
 */
export function toDepositTransaction(record: DepositRecord): Transaction {
  return {
    kind: "deposit",
    externalId:
      record.id ??
      record.txId ??
      `deposit-${record.insertTime ?? 0}-${record.coin}-${record.amount}`,
    // Positive: value arrived.
    amount: numOr0(record.amount),
    asset: record.coin.toUpperCase(),
    occurredAt: isoFromBinanceTime(record.insertTime) ?? isoFromMs(0),
    status: statusOf(DEPOSIT_STATUS, record.status),
    description: "",
    network: record.network ?? null,
    txId: record.txId ?? null,
    raw: record,
  };
}

/**
 * A withdrawal.
 *
 * Two things Binance does here that nothing else does. First, `amount` is what left
 * the address and `transactionFee` is charged on top, so the balance moved by the sum
 * of the two — recording only `amount` leaves the ledger permanently short by the fee.
 * Second, `applyTime` is a string in a format with no timezone marker, which is why it
 * goes through `isoFromBinanceTime` rather than `new Date()`.
 *
 * `completeTime` is preferred over `applyTime` when present, because a withdrawal that
 * sat awaiting approval for two days moved the balance when it completed.
 */
export function toWithdrawalTransaction(record: WithdrawRecord): Transaction {
  const fee = num(record.transactionFee);
  return {
    kind: "withdrawal",
    externalId:
      record.id ??
      record.txId ??
      `withdrawal-${record.applyTime ?? ""}-${record.coin}-${record.amount}`,
    amount: -numOr0(record.amount),
    asset: record.coin.toUpperCase(),
    occurredAt:
      isoFromBinanceTime(record.completeTime) ??
      isoFromBinanceTime(record.applyTime) ??
      isoFromMs(0),
    status: statusOf(WITHDRAW_STATUS, record.status),
    description: record.info ?? "",
    network: record.network ?? null,
    txId: record.txId ?? null,
    // Signed like every other fee in the codebase: negative because it was charged.
    fee: fee === null ? null : -fee,
    feeCurrency: fee === null ? null : record.coin.toUpperCase(),
    raw: record,
  };
}

/* ---------------------------------------------------------------- */
/* Transactions: the futures income ledger                           */
/* ---------------------------------------------------------------- */

/**
 * `incomeType` → our kind. Everything Binance documents for `/fapi/v1/income` and
 * `/dapi/v1/income`, including the spellings that look like mistakes and are not.
 *
 * `DELIVERED_SETTELMENT` is Binance's typo for the delivery settlement of a dated
 * contract and it is spelled exactly that way on the wire; correcting it here would
 * mean the case never matches and every quarterly settlement lands in `adjustment`.
 *
 * `INSURANCE_CLEAR` is what a liquidation clearance is called. It is an `adjustment`
 * rather than a `fee` because it is not a charge for a service — it is the insurance
 * fund taking or returning the remainder of a liquidated position, and filing it under
 * fees would inflate the trader's cost-of-trading figure with something that is not a
 * cost of trading.
 */
const INCOME_KIND: Record<string, TransactionKind> = {
  TRANSFER: "transfer",
  INTERNAL_TRANSFER: "transfer",
  CROSS_COLLATERAL_TRANSFER: "transfer",
  STRATEGY_UMFUTURES_TRANSFER: "transfer",
  COIN_SWAP_DEPOSIT: "transfer",
  COIN_SWAP_WITHDRAW: "transfer",
  AUTO_EXCHANGE: "transfer",
  REALIZED_PNL: "realisedPnl",
  FUNDING_FEE: "funding",
  COMMISSION: "fee",
  POSITION_LIMIT_INCREASE_FEE: "fee",
  OPTIONS_PREMIUM_FEE: "fee",
  DELIVERED_SETTELMENT: "fee",
  REFERRAL_KICKBACK: "rebate",
  COMMISSION_REBATE: "rebate",
  API_REBATE: "rebate",
  FEE_RETURN: "rebate",
  CONTEST_REWARD: "rebate",
  WELCOME_BONUS: "rebate",
  BFUSD_REWARD: "rebate",
  INSURANCE_CLEAR: "adjustment",
  OPTIONS_SETTLE_PROFIT: "adjustment",
};

/**
 * A stable identity for an income row.
 *
 * `tranId` is documented as unique only *within* an income type for a user, so it is
 * not on its own a primary key: a `COMMISSION` and the `REALIZED_PNL` of the same fill
 * can carry the same `tranId`, and keying on it alone silently drops one of the two.
 * The income type is therefore part of the id. Where `tranId` is absent altogether the
 * remaining fields are combined, which is stable across re-reads of the same window
 * because every one of them is reported by Binance rather than computed here.
 */
export const incomeExternalId = (record: IncomeRecord): string => {
  const tran = record.tranId === undefined || record.tranId === "" ? null : String(record.tranId);
  if (tran) return `${record.incomeType}-${tran}`;
  return `${record.incomeType}-${record.time}-${record.symbol ?? ""}-${record.asset}-${record.income}`;
};

/**
 * One row of the futures income ledger.
 *
 * `amount` is `income` unchanged. This is the one payload in the provider that arrives
 * already signed — a funding payment the trader made is `"-0.00842"` — so the negation
 * applied to `commission` everywhere else must NOT be applied here. Doing both is how
 * every funding payment in a ledger ends up with the wrong sign, and the resulting
 * total still looks like a plausible number.
 *
 * The three kinds that require a symbol only get one when Binance actually sent it.
 * `FUNDING_FEE` and `REALIZED_PNL` always do in practice, but "in practice" is not a
 * guarantee, and a `funding` row with an empty symbol would join against no instrument
 * at all. Those degrade to `adjustment`, keeping the money in the ledger and the
 * provider's own wording in `description`, rather than being dropped.
 */
export function toIncomeTransaction(
  record: IncomeRecord,
  segment: BinanceSegment,
  symbols: SymbolResolver,
): Transaction {
  const kind = INCOME_KIND[record.incomeType] ?? "adjustment";
  const base = {
    externalId: incomeExternalId(record),
    amount: numOr0(record.income),
    asset: record.asset.toUpperCase(),
    occurredAt: isoFromMs(record.time),
    // The income ledger only ever reports movements that already settled.
    status: "completed" as TransactionStatus,
    description: record.info ?? "",
    raw: record,
  };
  const providerSymbol = record.symbol ?? "";
  const symbol = providerSymbol ? symbols.parse(providerSymbol, segment).normalised : "";

  switch (kind) {
    case "funding":
      if (!providerSymbol) break;
      return {
        ...base,
        kind: "funding",
        providerSymbol,
        symbol,
        // The ledger reports the payment, never the rate that produced it. Deriving
        // one by dividing by the notional would be a guess at the mark price used.
        fundingRate: null,
      };
    case "realisedPnl":
      if (!providerSymbol) break;
      return {
        ...base,
        kind: "realisedPnl",
        providerSymbol,
        symbol,
        // Binance has no position ids; `tradeId` in `raw` links the row to its fill.
        positionExternalId: null,
      };
    case "fee":
      return {
        ...base,
        kind: "fee",
        providerSymbol: providerSymbol || null,
        symbol: symbol || null,
      };
    case "transfer":
      return {
        ...base,
        kind: "transfer",
        // The income ledger says a transfer happened and how much, never between which
        // two wallets. `TRANSFER` on `/fapi` means spot↔USD-M, but the direction is only
        // in the sign, so naming a `fromAccount` would be an invention.
        fromAccount: null,
        toAccount: null,
      };
    case "rebate":
      return { ...base, kind: "rebate" };
    default:
      break;
  }
  return { ...base, kind: "adjustment" };
}

/* ---------------------------------------------------------------- */
/* Key permissions                                                   */
/* ---------------------------------------------------------------- */

/** The restriction flags that mean some form of trading is enabled. */
const TRADE_FLAGS = [
  "enableSpotAndMarginTrading",
  "enableFutures",
  "enableMargin",
  "enableVanillaOptions",
  "enablePortfolioMarginTrading",
  "enableFixApiTrade",
] as const;

/**
 * What the key is allowed to do, from the one endpoint that reports it.
 *
 * `GET /sapi/v1/account/apiRestrictions` answers about the *key*, which is the
 * question worth asking. `GET /api/v3/account` also returns `canTrade` and
 * `canWithdraw`, but those describe the *account* — they are true for almost every
 * funded Binance account regardless of what the key can do — and reading them as key
 * permissions produces a withdrawal warning on a correctly scoped read-only key,
 * which trains the trader to ignore the warning.
 *
 * `scopes` are Binance's own field names rather than a prettified rendering, so that
 * an audit trail says what the provider said.
 */
export function toKeyPermissions(restrictions: ApiRestrictions): KeyPermissions {
  const scopes = Object.entries(restrictions)
    .filter(([key, value]) => value === true && key.startsWith("enable"))
    .map(([key]) => key)
    .sort();
  if (restrictions.permitsUniversalTransfer) scopes.push("permitsUniversalTransfer");
  if (restrictions.ipRestrict) scopes.push("ipRestrict");

  return {
    read: restrictions.enableReading === true,
    trade: TRADE_FLAGS.some((flag) => restrictions[flag] === true),
    withdraw: restrictions.enableWithdrawals === true,
    transfer:
      restrictions.enableInternalTransfer === true ||
      restrictions.permitsUniversalTransfer === true,
    scopes,
    introspected: true,
  };
}

/**
 * The sentences to put in front of the trader after a successful verify.
 *
 * Written as advice that is actually actionable, which required knowing something
 * about how Binance's key permissions work that is easy to get wrong: **there is no
 * read-only futures permission.** `Enable Futures` grants reading *and* trading on
 * `/fapi` and `/dapi` together, and a key without it is refused with `-2015` on every
 * futures read. So a trader who wants their futures P&L in FortaFlow has to grant a
 * key that could also place futures orders, and telling them to remove that
 * permission — the obvious advice — would break the sync they just set up.
 *
 * What is worth interrupting them over is `Enable Withdrawals`, which FortaFlow never
 * uses and which turns a leaked key from an information loss into a theft.
 */
export function permissionWarnings(
  permissions: KeyPermissions,
  restrictions: ApiRestrictions,
): string[] {
  const warnings: string[] = [];
  if (permissions.withdraw) {
    warnings.push(
      "This key can withdraw funds. FortaFlow never withdraws and never needs that permission — " +
        "consider replacing it with a key that has Enable Withdrawals switched off.",
    );
  }
  if (permissions.transfer) {
    warnings.push(
      "This key can move funds between your Binance wallets (Universal Transfer). FortaFlow only " +
        "reads, so this permission is not needed either.",
    );
  }
  if (restrictions.enableFutures === true) {
    warnings.push(
      "Reading your futures history requires the Enable Futures permission, and Binance does not " +
        "offer a read-only version of it — the same permission also allows placing futures orders. " +
        "That is Binance's design, not a FortaFlow requirement: nothing here ever sends an order.",
    );
  }
  if (restrictions.ipRestrict === true) {
    warnings.push(
      "This key is restricted to specific IP addresses. Syncs run from Supabase's edge network, " +
        "whose addresses vary, so an unrestricted key or an allow-list covering them is needed.",
    );
  }
  if (!permissions.read) {
    warnings.push(
      "This key does not have Enable Reading, so there is nothing it can show us. Create a key " +
        "with reading enabled.",
    );
  }
  return warnings;
}
