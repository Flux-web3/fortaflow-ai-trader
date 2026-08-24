/**
 * Binance's read payloads, exactly as the API returns them.
 *
 * Every field name here was verified rather than remembered:
 *   spot     `rest-api.md` in github.com/binance/binance-spot-api-docs (the canonical
 *            source the docs site renders)
 *   wallet   developers.binance.com/docs/wallet/…, cross-checked against the
 *            generated models in github.com/binance/binance-connector-python
 *   futures  the same connector's generated response models, which are produced from
 *            Binance's own OpenAPI specs
 * Existence of every path was also confirmed against the live API: an unsigned
 * request answers `-1102` or `-2014` where the endpoint exists and `404` where it
 * does not.
 *
 * Numbers arrive as strings and stay strings here. Parsing at the boundary would
 * throw away the provider's exact decimal representation before `raw` can preserve
 * it, and `raw` is what a reconciliation dispute is settled with.
 */

/* ---------------------------------------------------------------- */
/* Spot — /api/v3 and /sapi/v1                                       */
/* ---------------------------------------------------------------- */

/** `GET /api/v3/account`, weight 20. */
export interface SpotAccount {
  makerCommission?: number;
  takerCommission?: number;
  canTrade?: boolean;
  canWithdraw?: boolean;
  canDeposit?: boolean;
  updateTime?: number;
  accountType?: string;
  balances?: { asset: string; free: string; locked: string }[];
  /** `["SPOT"]`, `["SPOT","MARGIN"]`. The account's, not the key's. */
  permissions?: string[];
  uid?: number;
}

/**
 * `GET /api/v3/myTrades`, weight 20 without `orderId`.
 *
 * No `side` field: the side is `isBuyer`. No realised P&L, because spot has no
 * positions to realise against.
 */
export interface SpotTrade {
  symbol: string;
  id: number;
  orderId: number;
  orderListId?: number;
  price: string;
  qty: string;
  quoteQty: string;
  commission: string;
  commissionAsset: string;
  time: number;
  isBuyer: boolean;
  isMaker: boolean;
  isBestMatch?: boolean;
}

/**
 * `GET /api/v3/allOrders`, weight 20.
 *
 * `cummulativeQuoteQty` is Binance's spelling, typo included, and the docs warn it
 * can be negative on old orders meaning "not available" — which is why the average
 * price is only computed when both it and `executedQty` are positive.
 */
export interface SpotOrder {
  symbol: string;
  orderId: number;
  orderListId?: number;
  clientOrderId?: string;
  price: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: string;
  timeInForce: string;
  type: string;
  side: string;
  stopPrice?: string;
  icebergQty?: string;
  time: number;
  updateTime?: number;
  isWorking?: boolean;
  workingTime?: number;
  origQuoteOrderQty?: string;
  selfTradePreventionMode?: string;
}

/** `GET /sapi/v1/account/apiRestrictions`, weight 1. The key's own permissions. */
export interface ApiRestrictions {
  ipRestrict?: boolean;
  createTime?: number;
  enableReading?: boolean;
  enableWithdrawals?: boolean;
  enableInternalTransfer?: boolean;
  enableMargin?: boolean;
  enableFutures?: boolean;
  permitsUniversalTransfer?: boolean;
  enableVanillaOptions?: boolean;
  enableFixApiTrade?: boolean;
  enableFixReadOnly?: boolean;
  enableSpotAndMarginTrading?: boolean;
  enablePortfolioMarginTrading?: boolean;
}

/** `GET /sapi/v1/capital/deposit/hisrec`. `insertTime` is epoch ms. */
export interface DepositRecord {
  id?: string;
  amount: string;
  coin: string;
  network?: string;
  status?: number;
  address?: string;
  addressTag?: string;
  txId?: string;
  insertTime?: number;
  completeTime?: number;
  transferType?: number;
  walletType?: number;
}

/**
 * `GET /sapi/v1/capital/withdraw/history`.
 *
 * `applyTime` and `completeTime` are STRINGS — `"2019-10-12 11:12:02"`, UTC, with no
 * zone marker — while the deposit endpoint next door returns epoch integers. Feeding
 * that string to `new Date()` is interpreted as local time by some engines, which
 * silently shifts every withdrawal by the host's offset.
 */
export interface WithdrawRecord {
  id?: string;
  amount: string;
  transactionFee?: string;
  coin: string;
  status?: number;
  address?: string;
  txId?: string;
  applyTime?: string;
  completeTime?: string;
  network?: string;
  transferType?: number;
  withdrawOrderId?: string;
  info?: string;
  walletType?: number;
}

/* ---------------------------------------------------------------- */
/* Futures — /fapi (USD-M) and /dapi (COIN-M)                        */
/* ---------------------------------------------------------------- */

/**
 * `GET /fapi/v1/userTrades` and `GET /dapi/v1/userTrades`, weight 5.
 *
 * Note what changes from spot: there is a real `side`, the maker flag is `maker`
 * rather than `isMaker`, the fee asset can be BNB or the margin asset, and
 * `realizedPnl` is populated — this is the only fill payload of the three that
 * attributes a result to the fill itself. COIN-M adds `baseQty`, the size in coin,
 * because `qty` there is a count of contracts.
 */
export interface FuturesTrade {
  symbol: string;
  pair?: string;
  id: number;
  orderId: number;
  side: string;
  price: string;
  qty: string;
  quoteQty?: string;
  baseQty?: string;
  realizedPnl?: string;
  marginAsset?: string;
  commission: string;
  commissionAsset: string;
  time: number;
  positionSide?: string;
  buyer?: boolean;
  maker?: boolean;
}

/** `GET /fapi/v1/allOrders` and `GET /dapi/v1/allOrders`. */
export interface FuturesOrder {
  symbol: string;
  pair?: string;
  orderId: number;
  clientOrderId?: string;
  price: string;
  avgPrice?: string;
  origQty: string;
  executedQty: string;
  cumQuote?: string;
  cumBase?: string;
  status: string;
  timeInForce: string;
  type: string;
  origType?: string;
  side: string;
  positionSide?: string;
  stopPrice?: string;
  reduceOnly?: boolean;
  closePosition?: boolean;
  workingType?: string;
  priceProtect?: boolean;
  time: number;
  updateTime?: number;
}

/**
 * `GET /fapi/v3/positionRisk`, weight 5.
 *
 * V3 replaced V2 in 2024 and returns only symbols the account actually has a
 * position or open order in, which is the difference between one response and four
 * hundred rows of zeroes. What it removed is the configuration: there is no
 * `leverage` and no `marginType` here any more, so both come from
 * `GET /fapi/v1/symbolConfig` and a USD-M position without that second call has an
 * honest `null` leverage rather than a fabricated `1`.
 *
 * `positionAmt` is signed — negative for a short — while `Position.quantity` is not.
 */
export interface UsdmPositionRisk {
  symbol: string;
  positionSide?: string;
  positionAmt: string;
  entryPrice?: string;
  breakEvenPrice?: string;
  markPrice?: string;
  unRealizedProfit?: string;
  liquidationPrice?: string;
  isolatedMargin?: string;
  isolatedWallet?: string;
  notional?: string;
  marginAsset?: string;
  initialMargin?: string;
  maintMargin?: string;
  adl?: number;
  updateTime?: number;
}

/** `GET /fapi/v1/symbolConfig`: the per-symbol configuration V3 stopped returning. */
export interface SymbolConfig {
  symbol: string;
  marginType?: string;
  isAutoAddMargin?: boolean;
  leverage?: number;
  maxNotionalValue?: string;
}

/**
 * `GET /dapi/v1/positionRisk`.
 *
 * COIN-M never split its position endpoint, so unlike USD-M V3 it still carries
 * `leverage` and `marginType` inline. Two surfaces of the same exchange, two shapes:
 * this is why the position mapper takes the segment.
 */
export interface CoinmPositionRisk {
  symbol: string;
  positionSide?: string;
  positionAmt: string;
  entryPrice?: string;
  breakEvenPrice?: string;
  markPrice?: string;
  unRealizedProfit?: string;
  liquidationPrice?: string;
  leverage?: string;
  maxQty?: string;
  marginType?: string;
  isolatedMargin?: string;
  isAutoAddMargin?: string;
  notionalValue?: string;
  updateTime?: number;
}

/**
 * `GET /fapi/v3/balance` and `GET /dapi/v1/balance`.
 *
 * `maxWithdrawAmount` on USD-M is `withdrawAvailable` on COIN-M, for the same figure.
 * Neither reports a locked amount, so it is derived — see `toFuturesBalance`.
 */
export interface FuturesBalance {
  accountAlias?: string;
  asset: string;
  balance: string;
  crossWalletBalance?: string;
  crossUnPnl?: string;
  availableBalance?: string;
  maxWithdrawAmount?: string;
  withdrawAvailable?: string;
  marginAvailable?: boolean;
  updateTime?: number;
}

/**
 * `GET /fapi/v1/income` and `GET /dapi/v1/income`, weight 30.
 *
 * The single most useful endpoint on the derivatives side and the most limited: it
 * serves the last three months only, pages by `page` rather than by cursor or id, and
 * `income` is already signed — a funding payment the trader made is negative here, so
 * re-signing it would flip every one of them.
 */
export interface IncomeRecord {
  symbol?: string;
  incomeType: string;
  income: string;
  asset: string;
  info?: string;
  time: number;
  tranId?: number | string;
  tradeId?: string;
}

/** `GET /fapi/v3/account` and `GET /dapi/v1/account`, the header figures only. */
export interface FuturesAccount {
  totalWalletBalance?: string;
  totalMarginBalance?: string;
  totalUnrealizedProfit?: string;
  totalInitialMargin?: string;
  totalMaintMargin?: string;
  totalPositionInitialMargin?: string;
  availableBalance?: string;
  maxWithdrawAmount?: string;
  assets?: FuturesBalance[];
  canTrade?: boolean;
  canWithdraw?: boolean;
  canDeposit?: boolean;
  feeTier?: number;
}

/** `GET /api/v3/time`, `GET /fapi/v1/time`, `GET /dapi/v1/time`. Public, weight 1. */
export interface ServerTime {
  serverTime: number;
}
