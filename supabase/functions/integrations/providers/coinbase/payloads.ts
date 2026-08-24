/**
 * The Advanced Trade response shapes this adapter reads, transcribed from Coinbase's
 * published OpenAPI document rather than from a captured response.
 *
 * WHY EVERY FIELD IS OPTIONAL
 * Coinbase's schemas mark almost nothing `required` — `has_next` on the accounts
 * envelope and `status` on an order are close to the only two. That is not laxity in the
 * document; it reflects a gRPC-gateway backend where an unset field is simply absent
 * from the JSON. So these interfaces say `?` wherever the spec does, and the mapping
 * layer treats absence as a case rather than as an error. An interface that promised
 * `price: string` would be a lie that surfaces as `undefined.trim()` three files away.
 *
 * WHY THE MONETARY FIELDS ARE TYPED `string`
 * Because they are strings on the wire. See `scalars.ts` for why that matters and why
 * the original text survives into the `raw` column untouched.
 */

/** `{ value, currency }`, the envelope around every balance figure. */
export interface CoinbaseAmount {
  value?: string;
  currency?: string;
}

/**
 * A per-currency wallet, which is what Coinbase calls an "account".
 *
 * Worth being explicit about, because the word does not mean what it means elsewhere in
 * FortaFlow: this is one currency's balance inside a portfolio — a BTC wallet, a USD
 * wallet — not a tradable account. It maps to `Balance`. The tradable account is the
 * *portfolio*; see `CoinbasePortfolio`.
 */
export interface CoinbaseAccount {
  uuid?: string;
  name?: string;
  currency?: string;
  available_balance?: CoinbaseAmount;
  default?: boolean;
  active?: boolean;
  created_at?: string;
  updated_at?: string;
  deleted_at?: string;
  /** `ACCOUNT_TYPE_CRYPTO` | `ACCOUNT_TYPE_FIAT` | `ACCOUNT_TYPE_PERP_FUTURES` | … */
  type?: string;
  ready?: boolean;
  /** Held against pending transfers, and therefore unavailable but still owned. */
  hold?: CoinbaseAmount;
  retail_portfolio_id?: string;
  /** `ACCOUNT_PLATFORM_CONSUMER` (spot) | `_CFM_CONSUMER` (US futures) | `_INTX`. */
  platform?: string;
}

export interface GetAccountsResponse {
  accounts?: CoinbaseAccount[];
  /** The only field the spec marks required. The end condition for the paging loop. */
  has_next?: boolean;
  cursor?: string;
  size?: number;
}

/**
 * A portfolio: the tradable account, and the thing a `ProviderAccount` row represents.
 *
 * `type` is `DEFAULT`, `CONSUMER` or `INTX`. `deleted` matters because Coinbase keeps
 * deleted portfolios in this listing, and syncing one produces an account row a trader
 * cannot see in Coinbase's own interface.
 */
export interface CoinbasePortfolio {
  name?: string;
  uuid?: string;
  type?: string;
  deleted?: boolean;
}

export interface GetPortfoliosResponse {
  portfolios?: CoinbasePortfolio[];
}

/** Portfolio-wide totals, all of them `{ value, currency }`. */
export interface PortfolioBalances {
  total_balance?: CoinbaseAmount;
  total_futures_balance?: CoinbaseAmount;
  total_cash_equivalent_balance?: CoinbaseAmount;
  total_crypto_balance?: CoinbaseAmount;
  futures_unrealized_pnl?: CoinbaseAmount;
  perp_unrealized_pnl?: CoinbaseAmount;
  total_equities_balance?: CoinbaseAmount;
}

/**
 * One asset's holding inside a portfolio breakdown.
 *
 * Richer than the `/accounts` listing — it carries `cost_basis`, `average_entry_price`
 * and `unrealized_pnl`, which the flat account listing does not — and it is the reason
 * balances are read from the breakdown when the breakdown is reachable.
 */
export interface SpotPosition {
  asset?: string;
  account_uuid?: string;
  total_balance_fiat?: number;
  total_balance_crypto?: number;
  available_to_trade_fiat?: number;
  available_to_trade_crypto?: number;
  allocation?: number;
  cost_basis?: CoinbaseAmount;
  is_cash?: boolean;
  average_entry_price?: CoinbaseAmount;
  unrealized_pnl?: number;
  asset_uuid?: string;
}

/**
 * A derivatives position, in the two flavours the breakdown reports separately.
 *
 * Typed loosely on purpose. FortaFlow's futures coverage on Coinbase is not the reason
 * this adapter exists, the fields differ between the perp and futures arrays, and
 * Coinbase is retiring the international derivatives product it belongs to — see the
 * descriptor's limitations. Declaring only what is mapped keeps the honest surface
 * honest; the rest survives in `raw` regardless.
 */
export interface DerivativePosition {
  product_id?: string;
  side?: string;
  net_size?: string;
  number_of_contracts?: string;
  entry_vwap?: CoinbaseAmount;
  entry_price?: CoinbaseAmount;
  mark_price?: CoinbaseAmount;
  liquidation_price?: CoinbaseAmount;
  unrealized_pnl?: CoinbaseAmount;
  leverage?: string;
  margin_type?: string;
  position_side?: string;
  expiry?: string;
}

export interface PortfolioBreakdown {
  portfolio?: CoinbasePortfolio;
  portfolio_balances?: PortfolioBalances;
  spot_positions?: SpotPosition[];
  perp_positions?: DerivativePosition[];
  futures_positions?: DerivativePosition[];
}

export interface GetPortfolioBreakdownResponse {
  breakdown?: PortfolioBreakdown;
}

/**
 * One fill. The atomic record the whole product is computed from.
 *
 * `entry_id` is the fill's own unique id and `trade_id` is not — the spec describes
 * `trade_id` as the id of the *trade*, which a single fill shares with others in some
 * cases. `entry_id` is therefore what `Execution.externalId` is built from, because that
 * field is the conflict key that makes a re-run idempotent, and keying on `trade_id`
 * would have two fills of one trade overwrite each other and quietly halve a volume.
 *
 * `size_in_quote` is the trap in this payload: when true, `size` is denominated in the
 * **quote** currency rather than the base. See `map/fills.ts`.
 */
export interface CoinbaseFill {
  entry_id?: string;
  trade_id?: string;
  order_id?: string;
  trade_time?: string;
  trade_type?: string;
  price?: string;
  size?: string;
  commission?: string;
  product_id?: string;
  sequence_timestamp?: string;
  /** `MAKER` | `TAKER` | `UNKNOWN_LIQUIDITY_INDICATOR`. */
  liquidity_indicator?: string;
  size_in_quote?: boolean;
  user_id?: string;
  /** `BUY` | `SELL`. */
  side?: string;
  retail_portfolio_id?: string;
}

export interface ListFillsResponse {
  fills?: CoinbaseFill[];
  cursor?: string;
}

/**
 * One order.
 *
 * `status` is the one field the spec marks required, which is convenient: it is also the
 * field that decides whether an order belongs in the working set or the history.
 */
export interface CoinbaseOrder {
  order_id?: string;
  product_id?: string;
  user_id?: string;
  /** `BUY` | `SELL`. */
  side?: string;
  client_order_id?: string;
  /** `PENDING` | `OPEN` | `FILLED` | `CANCELLED` | `EXPIRED` | `FAILED` | `QUEUED` | … */
  status?: string;
  /** `GOOD_UNTIL_CANCELLED` | `GOOD_UNTIL_DATE_TIME` | `IMMEDIATE_OR_CANCEL` | … */
  time_in_force?: string;
  created_time?: string;
  last_fill_time?: string;
  completion_percentage?: string;
  filled_size?: string;
  average_filled_price?: string;
  fee?: string;
  number_of_fills?: string;
  filled_value?: string;
  pending_cancel?: boolean;
  size_in_quote?: boolean;
  total_fees?: string;
  size_inclusive_of_fees?: boolean;
  total_value_after_fees?: string;
  /** `UNKNOWN_ORDER_TYPE` | `MARKET` | `LIMIT` | `STOP` | `STOP_LIMIT` | `BRACKET` | … */
  order_type?: string;
  /** `SPOT` | `FUTURE` | `EQUITY` | … */
  product_type?: string;
  reject_reason?: string;
  reject_message?: string;
  cancel_message?: string;
  settled?: boolean;
  is_liquidation?: boolean;
  leverage?: string;
  /** `CROSS` | `ISOLATED`. */
  margin_type?: string;
  outstanding_hold_amount?: string;
  retail_portfolio_id?: string;
  /**
   * The nested request that created the order, which is where a limit price lives.
   *
   * Untyped beyond `unknown` because it is a discriminated union of a dozen order
   * configurations — market IOC, limit GTC, limit GTD, stop-limit, bracket, TWAP — and
   * `map/orders.ts` reads two fields out of whichever one is present. Typing all twelve
   * to read `limit_price` and `stop_price` would be a lot of surface for no more safety.
   */
  order_configuration?: Record<string, unknown>;
}

export interface ListOrdersResponse {
  orders?: CoinbaseOrder[];
  has_next?: boolean;
  cursor?: string;
  sequence?: string;
}

/**
 * What the key is allowed to do, from `GET /key_permissions`.
 *
 * The `can_trade`/`can_transfer` pair is the reason this endpoint is worth a request on
 * every verify: FortaFlow needs neither, and a key that holds them is a risk the trader
 * took for no benefit. Saying so is more useful than tolerating it silently.
 */
export interface KeyPermissionsResponse {
  can_view?: boolean;
  can_trade?: boolean;
  can_transfer?: boolean;
  portfolio_uuid?: string;
  portfolio_type?: string;
}

/** `GET /time`. `epoch_seconds` and `epoch_millis` arrive as strings. */
export interface ServerTimeResponse {
  iso?: string;
  /**
   * Both spellings, because the live endpoint and the published schema disagree.
   *
   * Coinbase's OpenAPI document names these `epoch_seconds` and `epoch_millis`. The
   * deployed endpoint answers `epochSeconds` and `epochMillis` — verified against
   * `GET https://api.coinbase.com/api/v3/brokerage/time`, which needs no credential and
   * returned camelCase. Reading only the documented spelling yields `undefined`, which
   * would make the clock skew silently null and take the diagnostic value of `verify()`
   * with it. Both are declared and `serverTime()` prefers whichever is present.
   */
  epoch_seconds?: string;
  epoch_millis?: string;
  epochSeconds?: string;
  epochMillis?: string;
}

/**
 * A tradable product, from the market-data listing.
 *
 * Confirmed against the live public endpoint rather than the schema alone: this listing
 * needs no credential, so the field names below were read off an actual response.
 *
 * `alias`/`alias_to` matter more than they look. Coinbase runs `XRP-USD` and `XRP-USDC`
 * as aliases of one book, so the same fill can be reported under either id depending on
 * which the order named. Both are kept so a symbol lookup can resolve either.
 */
export interface CoinbaseProduct {
  product_id?: string;
  base_currency_id?: string;
  quote_currency_id?: string;
  base_name?: string;
  quote_name?: string;
  base_display_symbol?: string;
  quote_display_symbol?: string;
  display_name?: string;
  /** The smallest base-asset step. Its decimal places are the quantity precision. */
  base_increment?: string;
  quote_increment?: string;
  /** Present on the live response and absent from some versions of the schema. */
  price_increment?: string;
  base_min_size?: string;
  base_max_size?: string;
  quote_min_size?: string;
  price?: string;
  /** `SPOT` | `FUTURE` | `EQUITY` | … */
  product_type?: string;
  /** `online` when tradable. */
  status?: string;
  is_disabled?: boolean;
  trading_disabled?: boolean;
  view_only?: boolean;
  new?: boolean;
  alias?: string;
  alias_to?: string[];
  product_venue?: string;
  fcm_trading_session_details?: unknown;
  future_product_details?: { contract_size?: string; contract_expiry?: string } | null;
}

export interface ListProductsResponse {
  products?: CoinbaseProduct[];
  num_products?: number;
}

/** The gRPC-gateway error envelope every failed call returns. */
export interface CoinbaseErrorBody {
  error?: string;
  code?: number;
  message?: string;
  error_details?: string;
  details?: unknown[];
}
