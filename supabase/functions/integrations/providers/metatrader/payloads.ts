/**
 * MetaApi's own wire shapes, transcribed from its documentation.
 *
 * These are declared rather than imported because MetaApi ships no types for its
 * REST surface — the published `metaapi.cloud-sdk` package is a Node SDK that opens
 * a WebSocket and cannot run on an Edge Function, so the REST payloads have to be
 * written down somewhere. Writing them down here, once, is what lets every mapper
 * below be a pure function over a named shape instead of a pile of
 * `(payload as Record<string, unknown>)["profit"]`.
 *
 * Every field is optional except `id`, because the thing being modelled is a JSON
 * body from a third party and a required field in a type does not make the field
 * arrive. MetaApi's docs mark a dozen of these required and its own examples then
 * omit some of them — `currencyDigits` is documented required and missing from the
 * account-information example on the very same page. A mapper that trusted the
 * annotation would throw on a live payload, so the annotation is not trusted.
 *
 * Field names, spellings and enum members are as MetaApi spells them, including
 * `realizedProfit` with a z (FortaFlow spells its own field `realisedPnl` with an s)
 * and the two documented misspellings noted at their declarations.
 *
 * Source: metaapi.cloud/docs/client and /docs/provisioning, fetched 2026-08-22 into
 * .scratch/mt-research/. Enum member lists are complete as of that fetch, and every
 * union below is widened with `(string & {})` because a provider adding a member is
 * not a reason for a sync to fail.
 */

/** A string union that still accepts an unlisted member, so a new one degrades. */
type Open<T extends string> = T | (string & {});

/** MetaApi's platform discriminator. Present on deals, orders and account info. */
export type MetaTraderPlatform = "mt4" | "mt5";

/* ------------------------------------------------------------------ */
/* Enum members                                                        */
/* ------------------------------------------------------------------ */

/**
 * Deal types. Note the last three drop the `_TYPE_` infix — `DEAL_DIVIDEND`, not
 * `DEAL_TYPE_DIVIDEND`. That is MetaApi's spelling and not a transcription slip;
 * a mapper matching on `DEAL_TYPE_DIVIDEND` would silently misfile every dividend.
 */
export type MetaApiDealType = Open<
  | "DEAL_TYPE_BUY"
  | "DEAL_TYPE_SELL"
  | "DEAL_TYPE_BALANCE"
  | "DEAL_TYPE_CREDIT"
  | "DEAL_TYPE_CHARGE"
  | "DEAL_TYPE_CORRECTION"
  | "DEAL_TYPE_BONUS"
  | "DEAL_TYPE_COMMISSION"
  | "DEAL_TYPE_COMMISSION_DAILY"
  | "DEAL_TYPE_COMMISSION_MONTHLY"
  | "DEAL_TYPE_COMMISSION_AGENT_DAILY"
  | "DEAL_TYPE_COMMISSION_AGENT_MONTHLY"
  | "DEAL_TYPE_INTEREST"
  | "DEAL_TYPE_BUY_CANCELED"
  | "DEAL_TYPE_SELL_CANCELED"
  | "DEAL_DIVIDEND"
  | "DEAL_DIVIDEND_FRANKED"
  | "DEAL_TAX"
>;

export type MetaApiDealEntryType = Open<
  "DEAL_ENTRY_IN" | "DEAL_ENTRY_OUT" | "DEAL_ENTRY_INOUT" | "DEAL_ENTRY_OUT_BY"
>;

export type MetaApiOrderType = Open<
  | "ORDER_TYPE_BUY"
  | "ORDER_TYPE_SELL"
  | "ORDER_TYPE_BUY_LIMIT"
  | "ORDER_TYPE_SELL_LIMIT"
  | "ORDER_TYPE_BUY_STOP"
  | "ORDER_TYPE_SELL_STOP"
  | "ORDER_TYPE_BUY_STOP_LIMIT"
  | "ORDER_TYPE_SELL_STOP_LIMIT"
  | "ORDER_TYPE_CLOSE_BY"
>;

export type MetaApiOrderState = Open<
  | "ORDER_STATE_STARTED"
  | "ORDER_STATE_PLACED"
  | "ORDER_STATE_CANCELED"
  | "ORDER_STATE_PARTIAL"
  | "ORDER_STATE_FILLED"
  | "ORDER_STATE_REJECTED"
  | "ORDER_STATE_EXPIRED"
  | "ORDER_STATE_REQUEST_ADD"
  | "ORDER_STATE_REQUEST_MODIFY"
  | "ORDER_STATE_REQUEST_CANCEL"
>;

/** Order filling mode. Distinct from the symbol spec's `SYMBOL_FILLING_*` list. */
export type MetaApiOrderFillingMode = Open<
  "ORDER_FILLING_FOK" | "ORDER_FILLING_IOC" | "ORDER_FILLING_RETURN"
>;

export type MetaApiOrderExpirationType = Open<
  "ORDER_TIME_GTC" | "ORDER_TIME_DAY" | "ORDER_TIME_SPECIFIED" | "ORDER_TIME_SPECIFIED_DAY"
>;

export type MetaApiPositionType = Open<"POSITION_TYPE_BUY" | "POSITION_TYPE_SELL">;

/**
 * How the account nets exposure. This — not `platform` — is what decides whether
 * two opposing positions on one symbol can coexist. An MT5 account may be either,
 * so branching on the platform to answer it would be wrong on real accounts.
 */
export type MetaApiMarginMode = Open<
  | "ACCOUNT_MARGIN_MODE_EXCHANGE"
  | "ACCOUNT_MARGIN_MODE_RETAIL_NETTING"
  | "ACCOUNT_MARGIN_MODE_RETAIL_HEDGING"
>;

export type MetaApiAccountTradeMode = Open<
  "ACCOUNT_TRADE_MODE_DEMO" | "ACCOUNT_TRADE_MODE_CONTEST" | "ACCOUNT_TRADE_MODE_REAL"
>;

/**
 * The symbol's price calculation mode, which is the only field MetaApi publishes
 * that says what asset class a symbol belongs to. `symbols.ts` classifies on it.
 */
export type MetaApiSymbolCalcMode = Open<
  | "SYMBOL_CALC_MODE_UNKNOWN"
  | "SYMBOL_CALC_MODE_FOREX"
  | "SYMBOL_CALC_MODE_FOREX_NO_LEVERAGE"
  | "SYMBOL_CALC_MODE_FUTURES"
  | "SYMBOL_CALC_MODE_CFD"
  | "SYMBOL_CALC_MODE_CFDINDEX"
  | "SYMBOL_CALC_MODE_CFDLEVERAGE"
  | "SYMBOL_CALC_MODE_EXCH_STOCKS"
  | "SYMBOL_CALC_MODE_EXCH_FUTURES"
  | "SYMBOL_CALC_MODE_EXCH_FUTURES_FORTS"
  | "SYMBOL_CALC_MODE_EXCH_BONDS"
  | "SYMBOL_CALC_MODE_EXCH_STOCKS_MOEX"
  | "SYMBOL_CALC_MODE_EXCH_BONDS_MOEX"
  | "SYMBOL_CALC_MODE_SERV_COLLATERAL"
>;

export type MetaApiSymbolTradeMode = Open<
  | "SYMBOL_TRADE_MODE_DISABLED"
  | "SYMBOL_TRADE_MODE_LONGONLY"
  | "SYMBOL_TRADE_MODE_SHORTONLY"
  | "SYMBOL_TRADE_MODE_CLOSEONLY"
  | "SYMBOL_TRADE_MODE_FULL"
>;

/* ------------------------------------------------------------------ */
/* The objects                                                         */
/* ------------------------------------------------------------------ */

/**
 * One deal — MetaTrader's record of a fill or of a balance operation.
 *
 * The two are the same object with a different `type`, which is the single most
 * consequential fact about this API: `GET /history-deals/time/...` returns the
 * trader's fills, their deposits, their withdrawals, their swap charges, their
 * dividends and their tax in one undifferentiated array. `map/deals.ts` forks on
 * `type` and every branch has to be handled, because a deal dropped on the floor is
 * a balance that will not reconcile.
 *
 * MT4 vs MT5, the one difference MetaApi documents on this object: `stopLoss` and
 * `takeProfit` mean different things per platform. On an MT5 *opening* deal they are
 * the levels of the order that opened the position; on every MT4 deal and on an MT5
 * *closing* deal they are the last known levels of the position. So they are not a
 * stable per-deal attribute and this adapter does not map them onto anything —
 * they stay in `raw`, where they cannot be mistaken for a per-fill figure.
 */
export interface MetaApiDeal {
  id: string;
  type?: MetaApiDealType;
  entryType?: MetaApiDealEntryType;
  symbol?: string;
  /** The EA's identifier. Documented optional here and required on order/position. */
  magic?: number;
  /** ISO 8601, UTC. The instant to key history on. */
  time?: string;
  /** The same instant in the broker's own timezone, `YYYY-MM-DD HH:mm:ss.SSS`. */
  brokerTime?: string;
  /** Lots, not units of the base asset. See `map/deals.ts` on why that is kept. */
  volume?: number;
  price?: number;
  /** Already signed by MetaTrader: negative when charged to the trader. */
  commission?: number;
  /** Financing. Signed. Mapped to a `funding` transaction, not folded into the fee. */
  swap?: number;
  /** Realised result. Carries the deposit/withdrawal amount on a balance deal. */
  profit?: number;
  /** MT5's position ticket. See `map/deals.ts` for what MT4 puts here. */
  positionId?: string;
  orderId?: string;
  comment?: string;
  brokerComment?: string;
  clientId?: string;
  platform?: MetaTraderPlatform;
  reason?: string;
  /** Rate from the symbol's profit currency to the account currency at deal time. */
  accountCurrencyExchangeRate?: number;
  stopLoss?: number;
  takeProfit?: number;
}

/**
 * One order — MetaTrader's record of an intent.
 *
 * `volume` is what was asked for and `currentVolume` is what is *left*, which is the
 * inverse of the `filledQuantity` FortaFlow stores. Reading `currentVolume` as
 * "filled" would report a completely untouched order as fully filled and a filled
 * one as untouched, so the subtraction in `map/orders.ts` is load-bearing.
 */
export interface MetaApiOrder {
  id: string;
  type?: MetaApiOrderType;
  state?: MetaApiOrderState;
  magic?: number;
  /** When it was placed. ISO 8601, UTC. */
  time?: string;
  brokerTime?: string;
  /** When it filled, cancelled or expired. Absent while still working. */
  doneTime?: string;
  doneBrokerTime?: string;
  symbol?: string;
  /** The limit or stop price. Documented required for pending orders only. */
  openPrice?: number;
  /** The limit leg of a stop-limit. MT5 only in practice; see `map/orders.ts`. */
  stopLimitPrice?: number;
  /** Live market price. Not populated on history orders. */
  currentPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  trailingStopLoss?: unknown;
  /** Requested volume, in lots. */
  volume?: number;
  /** Volume still outstanding, in lots. `volume - currentVolume` is the fill. */
  currentVolume?: number;
  /** Present only when a position is attached. Absent on a never-filled pending. */
  positionId?: string;
  comment?: string;
  brokerComment?: string;
  clientId?: string;
  platform?: MetaTraderPlatform;
  reason?: string;
  fillingMode?: MetaApiOrderFillingMode;
  expirationType?: MetaApiOrderExpirationType;
  expirationTime?: string;
  accountCurrencyExchangeRate?: number;
  /** The opposing position on an MT5 hedging close-by. */
  closeByPositionId?: string;
}

/**
 * One open position, as MT5 understands the word.
 *
 * MT4 has no positions collection in this sense. What MetaApi returns for an MT4
 * account on `GET /positions` is derived from MT4's open orders, because in MT4 an
 * open market order *is* the position — one ticket, one row, no separate id. The
 * consequences are handled in `map/positions.ts`.
 *
 * Note there is no `platform` field here, unlike on deals, orders and account
 * information. An MT4/MT5 branch cannot be taken from a position payload alone,
 * which is why every mapper in this adapter takes the platform as an argument
 * rather than reading it off the row.
 *
 * The three profit fields are not redundant and must not be derived from each other.
 * MetaApi documents `profit` as unrealised (on the still-open part, *excluding* swap
 * and commission) plus realised (on the already-closed part, *including* swap and
 * commission). So `profit !== unrealizedProfit + realizedProfit` on a partially
 * closed position, and computing one from the other two puts the commission in
 * twice.
 */
export interface MetaApiPosition {
  id: string;
  type?: MetaApiPositionType;
  symbol?: string;
  magic?: number;
  /** When the position was opened. ISO 8601, UTC. */
  time?: string;
  brokerTime?: string;
  /** Last modification. ISO 8601, UTC. */
  updateTime?: string;
  openPrice?: number;
  currentPrice?: number;
  currentTickValue?: number;
  stopLoss?: number;
  takeProfit?: number;
  trailingStopLoss?: unknown;
  /** Lots. */
  volume?: number;
  /** Total: unrealised on the open part plus realised on the closed part. */
  profit?: number;
  /** Realised on the closed part, including its swap and commission. */
  realizedProfit?: number;
  /** Unrealised on the open part, excluding swap and commission. */
  unrealizedProfit?: number;
  commission?: number;
  realizedCommission?: number;
  unrealizedCommission?: number;
  swap?: number;
  realizedSwap?: number;
  unrealizedSwap?: number;
  accountCurrencyExchangeRate?: number;
  comment?: string;
  brokerComment?: string;
  clientId?: string;
  reason?: string;
}

/**
 * The account header. The one payload that names the platform authoritatively.
 *
 * `login` is a number here and a string in the provisioning API's account model.
 * That is MetaApi's inconsistency, not a transcription error, and it is why
 * `map/accounts.ts` stringifies rather than comparing the two directly.
 */
export interface MetaApiAccountInformation {
  platform?: MetaTraderPlatform;
  /** The broker's own name for itself: "ICMarketsSC-Demo"'s owner, e.g. "IC Markets". */
  broker?: string;
  /** The account's deposit currency. Every figure below is denominated in it. */
  currency?: string;
  /** The trading server, e.g. "ICMarketsSC-Live04". */
  server?: string;
  balance?: number;
  /** Liquidation value: balance plus floating profit. */
  equity?: number;
  margin?: number;
  freeMargin?: number;
  leverage?: number;
  marginLevel?: number;
  tradeAllowed?: boolean;
  /**
   * True when the credential MetaApi holds is an *investor* (read-only) password.
   * Documented as supported on g2 infrastructure only, so `undefined` here means
   * "not reported", never "a master password was used". `map/accounts.ts` keeps that
   * distinction because collapsing it would tell a trader their credential was
   * read-only when nobody checked.
   */
  investorMode?: boolean;
  marginMode?: MetaApiMarginMode;
  name?: string;
  login?: number | string;
  credit?: number;
  accountCurrencyExchangeRate?: number;
  /** Demo, contest or real. This is what `Environment` is derived from. */
  type?: MetaApiAccountTradeMode;
  currencyDigits?: number;
}

/**
 * A symbol's specification. The only source of truth for what a market *is*.
 *
 * `maintenanceMargin` is spelled correctly in MetaApi's field table and misspelled
 * `maintenenceMargin` in one of its own examples. Both keys are declared so that
 * whichever a live payload uses, nothing is silently zero.
 */
export interface MetaApiSymbolSpecification {
  symbol: string;
  /** Units of the base asset one lot represents. 100000 for a standard forex lot. */
  contractSize?: number;
  tickSize?: number;
  minVolume?: number;
  maxVolume?: number;
  volumeStep?: number;
  /** Decimal places the price is quoted to. This is `pricePrecision`. */
  digits?: number;
  point?: number;
  description?: string;
  /** The asset being traded — "EUR" on EURUSD, "XAU" on gold. */
  baseCurrency?: string;
  /** What profit is denominated in — "USD" on EURUSD. MetaApi's quote asset. */
  profitCurrency?: string;
  /** What margin is charged in. Not the quote asset in general. */
  marginCurrency?: string;
  /** The asset-class discriminator. See `symbols.ts`. */
  priceCalculationMode?: MetaApiSymbolCalcMode;
  tradeMode?: MetaApiSymbolTradeMode;
  /** The broker's folder for the symbol: "Forex\\Majors", "CFD\\Indices". */
  path?: string;
  /** Set on dated contracts — futures and options. Absent on spot, forex and CFDs. */
  expirationTime?: string;
  startTime?: string;
  optionStrike?: number;
  /** Defined for spot and CFD symbols only, per MetaApi. */
  pipSize?: number;
  initialMargin?: number;
  maintenanceMargin?: number;
  /** MetaApi's own example misspells the key. Tolerated rather than trusted. */
  maintenenceMargin?: number;
  swapLong?: number;
  swapShort?: number;
  fillingModes?: string[];
  allowedOrderTypes?: string[];
  allowedExpirationModes?: string[];
  executionMode?: string;
  swapMode?: string;
  stopsLevel?: number;
  freezeLevel?: number;
}

/** `GET /server-time`. No field table is published; treat every field as optional. */
export interface MetaApiServerTime {
  /** ISO 8601, UTC. */
  time?: string;
  brokerTime?: string;
  lastQuoteTime?: string;
  lastQuoteBrokerTime?: string;
}

/**
 * One row from the provisioning API's `GET /users/current/accounts`.
 *
 * This is the *only* place the platform is stated before a connection is live:
 * `version` is 4 or 5 as a number. Account information reports `platform` as
 * `"mt4"`/`"mt5"` instead, and the two have to agree for the adapter to behave, so
 * `map/accounts.ts` normalises both onto one `MetaTraderPlatform`.
 *
 * `state` matters for cost as much as for correctness: MetaApi bills a deployed
 * account and stops billing an undeployed one, so an adapter that reads this field
 * and reports `DEPLOYED` accurately is also the thing that makes the cost model in
 * docs/integrations/metatrader.md actionable.
 */
export interface MetaApiProvisionedAccount {
  /** MetaApi's uuid for the stored connection. This is the `accountId` in every path. */
  _id?: string;
  /** The trader's own label. */
  name?: string;
  /** The MetaTrader account number, as a string here and a number on account info. */
  login?: string | number;
  /** The trading server name. */
  server?: string;
  /** 4 or 5. MetaApi's numeric spelling of the platform. */
  version?: number;
  /** The region the account is deployed to, which selects the client API host. */
  region?: string;
  /** `CREATED`, `DEPLOYING`, `DEPLOYED`, `UNDEPLOYED`, `DEPLOY_FAILED`, … */
  state?: string;
  /** `CONNECTED`, `DISCONNECTED`, `DISCONNECTED_FROM_BROKER`. */
  connectionStatus?: string;
  /** `cloud-g1`, `cloud-g2`, `self-hosted`. Decides which fields are supported. */
  type?: string;
  /** `regular` or `high`. Defaults to high, and g2 offers only high. */
  reliability?: string;
  /** Virtual CPUs allocated. 1 unless the broker demanded more to provision. */
  resourceSlots?: number;
  /** Free-text tags MetaApi lets the subscriber set. */
  tags?: string[];
  baseCurrency?: string;
  brokerTimezone?: string;
}

/** MetaApi's error body. `Error` in its docs; renamed here to avoid the global. */
export interface MetaApiErrorBody {
  id?: number;
  /** The error class name: "ValidationError", "TooManyRequestsError", "NotFoundError". */
  error?: string;
  message?: string;
  numericCode?: number;
  stringCode?: string;
  details?: unknown;
  /**
   * On a 429. MetaApi documents two mutually inconsistent shapes for this object on
   * the same page, so nothing is read from it except `recommendedRetryTime`, which
   * appears in both — and note it is an absolute ISO datetime, not a seconds offset.
   */
  metadata?: {
    recommendedRetryTime?: string;
    exceededConfig?: string;
    exceededPeriod?: number;
    periodInSeconds?: number;
    type?: string;
    maxRequestsPerAccount?: number;
    [key: string]: unknown;
  };
}
