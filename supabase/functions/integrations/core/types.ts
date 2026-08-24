/**
 * The normalised entities every provider is flattened into.
 *
 * This file is the whole reason the layer above the adapters can be written once.
 * A Binance fill, a Bybit execution, an OKX trade fill, a Kraken trade and a
 * MetaTrader deal are five different payloads describing the same event, and the
 * sync engine, the reconciler, the database writer and the UI all want the sixth
 * thing: one shape that means the same on every provider. Every adapter converts
 * into these types and nothing above the adapter layer sees a provider payload
 * again except through `raw`.
 *
 * WHY THE INVARIANTS ARE LOAD-BEARING RATHER THAN TIDY
 * Each rule below exists because breaking it corrupts a trader's history in a way
 * that looks plausible on screen:
 *
 * Money and quantities are `number` in whole units — never a provider-scaled
 * integer, never a decimal string. cTrader sends money as an integer with a
 * per-account exponent, MetaApi sends floats, Binance and Bybit send decimal
 * strings. An account whose exponent was missed reports a balance a hundred times
 * too large and nothing in the app can tell that from a good week.
 *
 * Timestamps are ISO 8601 UTC strings. Providers send millisecond epochs
 * (Binance, Bybit), microseconds or nanoseconds (Kraken's futures history),
 * RFC 3339 (Coinbase) and plain seconds (several OKX fields). Converting in the
 * adapter, once, is the only way the engine can compare two providers' times.
 *
 * `side` is `"buy" | "sell"` on orders and executions, and `"long" | "short"` on
 * positions. These are not the same axis. A sell that closes a long is
 * `side: "sell"` on the execution and leaves the position `"long"` — recording the
 * closing side as the position's direction inverts every winning long in the
 * history, which is the single most damaging mapping bug available here.
 *
 * Fees are signed, negative when they cost the trader, and always carry
 * `feeCurrency`. An unsigned fee silently improves every trade's net result, and a
 * fee without its currency cannot be added to anything.
 *
 * `raw` keeps the provider's untouched payload on everything we persist, so a
 * mapping bug is fixable by re-reading stored rows rather than by re-syncing
 * every trader who ever connected an account.
 */

import type { Capability } from "./capabilities.ts";

/**
 * An ISO 8601 instant in UTC, as `new Date(ms).toISOString()` produces it —
 * `"2026-08-22T14:04:05.000Z"`.
 *
 * An alias rather than a branded type. A brand would catch a raw provider string
 * assigned by mistake, but every one of these ends up in a Postgres `timestamptz`
 * and in JSON on the wire, so the cast noise it would add at both boundaries
 * costs more than the one class of mistake it prevents. `toIso()` in
 * `core/normalise.ts` is where the guarantee is actually enforced.
 */
export type IsoInstant = string;

/** What a provider is, for the connect UI and for nothing else. */
export type ProviderKind = "broker" | "exchange";

/** Which set of books an account keeps. See `ProviderAccount`. */
export type Environment = "live" | "demo" | "sandbox";

/**
 * The direction of an intent or a fill. Not interchangeable with `PositionSide`.
 */
export type Side = "buy" | "sell";

/** The direction of held exposure. Not interchangeable with `Side`. */
export type PositionSide = "long" | "short";

/**
 * What kind of thing is being traded.
 *
 * `crypto` is the escape hatch for a spot-like crypto instrument a provider will
 * not tell us enough about to classify further; `cfd` covers a broker's synthetic
 * on anything. Both exist so an adapter never has to invent a classification it
 * cannot support from the provider's own instrument metadata.
 */
export type InstrumentKind =
  "spot" | "perp" | "future" | "option" | "forex" | "metal" | "index" | "cfd" | "crypto";

/* ------------------------------------------------------------------ */
/* Paging and windows — the engine's loop, not each adapter's           */
/* ------------------------------------------------------------------ */

/** Which of the three passes over an account's history a sync is making. */
export type SyncMode = "initial" | "incremental" | "reconcile";

/**
 * The slice of history a fetch is being asked for.
 *
 * Times are ISO strings for the same reason every other timestamp here is: the
 * window is logged, persisted on the job row and compared against `lastSyncedAt`,
 * and a second representation in epoch milliseconds beside them would be one more
 * pair of fields that can disagree. Adapters that need epochs call `epochMs()`
 * from `core/normalise.ts`.
 *
 * `cursor` is how a paginated read resumes. It is opaque to everything except the
 * adapter that produced it — a Binance `fromId`, a Bybit `nextPageCursor`, an OKX
 * `after`, or a composite the adapter encoded itself. The engine copies it from
 * the previous `Page` into the next window and never inspects it, which is what
 * lets six providers with six pagination styles share one loop.
 */
export interface SyncWindow {
  from: IsoInstant;
  to: IsoInstant;
  cursor?: string;
  /**
   * How many rows the caller would like per page. A hint: providers cap this and
   * an adapter should clamp to the documented maximum rather than pass it through.
   */
  pageLimit?: number;
  mode?: SyncMode;
}

/**
 * One page of a paginated read.
 *
 * `done` is separate from `cursor` on purpose. Several providers return a cursor
 * on the final page as well, and treating "cursor present" as "more to come"
 * turns a finished backfill into a loop that asks for the same empty page until
 * the function's wall-clock limit stops it. The adapter knows which condition
 * means the end — an empty batch, a batch shorter than the limit, an absent
 * cursor — and says so here.
 */
export interface Page<T> {
  items: T[];
  cursor?: string;
  done: boolean;
}

/* ------------------------------------------------------------------ */
/* Connections and accounts                                            */
/* ------------------------------------------------------------------ */

/**
 * The same vocabulary migration 0006 already uses for `broker_connections`.
 *
 * Reused rather than reinvented so that a trader looking at one card on
 * /connections and one on /accounts is not reading two different words for
 * "this is currently pulling".
 */
export type ConnectionStatus = "pending" | "connected" | "syncing" | "error" | "disconnected";

/**
 * One credential grant: one API key pair, one OAuth grant, one MetaTrader login.
 *
 * The distinction between this and `ProviderAccount` is the thing that made the
 * legacy `broker_connections` table awkward to extend. There, a connection *was*
 * an account, which is true of MetaTrader and false of everything else: one
 * Binance key reads spot, USD-M futures and COIN-M futures, one Kraken key reads
 * spot and futures, one Coinbase key reads every portfolio. Flattening those into
 * one row per account means storing the same encrypted secret three times and
 * having no single thing to revoke.
 *
 * Note what is absent: there is no credential field, encrypted or otherwise. A
 * `ProviderConnection` is the shape the engine and the browser see, and the
 * ciphertext lives in its own table that only the service-role key can read.
 */
export interface ProviderConnection {
  id: string;
  providerId: string;
  /** What the trader calls this connection. Free text, defaults to the provider name. */
  label: string;
  status: ConnectionStatus;
  environment: Environment;
  /** The provider's own id for the grant, where it has one. OAuth mostly; null for API keys. */
  externalId: string | null;
  createdAt: IsoInstant;
  /** When `verify()` last succeeded. Null on a connection that has never verified. */
  lastVerifiedAt: IsoInstant | null;
  /**
   * Why the last attempt failed, as a sentence, or "" when nothing is wrong.
   * Empty string rather than null so the UI never distinguishes "no error" from
   * "error not recorded" — the same choice migration 0006 made.
   */
  lastError: string;
  accounts: ProviderAccount[];
}

/**
 * Which set of books inside a connection an account keeps.
 *
 * This is a segment, not an asset class: `futures` covers both of Binance's
 * futures wallets and the settlement difference between them is carried by
 * `settleAsset`, because they are the same code path with a different base URL.
 */
export type AccountSegment =
  "spot" | "margin" | "futures" | "options" | "funding" | "portfolio" | "trading";

/**
 * A tradable account inside a connection.
 *
 * `externalId` is what every later request is addressed to, so it has to be
 * stable across syncs. Where a provider has no id for a segment — Binance does
 * not name its spot wallet — the adapter synthesises a constant (`"spot"`,
 * `"usdm"`, `"coinm"`) and must keep using the same constant forever, because it
 * is half of the uniqueness key the account row is upserted on.
 *
 * `capabilities` narrows the descriptor for this one account, and exists because
 * the descriptor cannot be honest without it. Binance as a provider supports
 * positions; a Binance *spot* account has none, and an engine that called
 * `fetchPositions` for it would either error or, worse, record margin borrowings
 * as open exposure. An absent list means "everything the descriptor declares".
 */
export interface ProviderAccount {
  externalId: string;
  /** What to show the trader: "Spot", "USD-M Futures", "MT5 5128834 (ICMarketsSC-Live)". */
  label: string;
  segment: AccountSegment;
  /** The account's own currency where it has a single one — MetaTrader, cTrader, Coinbase. */
  currency: string | null;
  /** What derivatives on this account settle in, when that is a property of the account. */
  settleAsset: string | null;
  environment: Environment;
  /** The broker's account number or the exchange's sub-account name, when there is one. */
  login: string | null;
  /** MetaTrader's trading server. Null everywhere it has no meaning. */
  server: string | null;
  capabilities?: Capability[];
  raw: unknown;
}

/* ------------------------------------------------------------------ */
/* Symbols and instruments                                             */
/* ------------------------------------------------------------------ */

/**
 * A symbol taken apart.
 *
 * Deriving this is not string manipulation, and the tempting shortcut — "the last
 * three or four characters are the quote asset" — is wrong often enough to corrupt
 * real accounts. It splits `ETHUSDT` correctly and `USDTUSD`, `BTCUSDC`, `1000PEPEUSDT`
 * and `EURUSD.pro` incorrectly, and it has no idea what to do with Kraken's `XXBTZUSD`
 * or an option's `BTC-26DEC25-100000-C`. So `parseSymbol()` is driven by the
 * provider's own instrument metadata wherever the provider publishes it, and the
 * heuristic is the last resort rather than the design.
 *
 * `normalised` is `BASE/QUOTE` for anything spot-like, with a kind suffix for
 * derivatives: `BTC/USDT:PERP`, `EUR/USD`, `BTC/USD:FUT@2025-12-26`. It exists so
 * two providers' names for the same market group together in the UI, and it is
 * explicitly not a key — `providerSymbol` is what addresses a request.
 */
export interface SymbolParts {
  base: string;
  quote: string;
  kind: InstrumentKind;
  /** What the contract settles in, when that differs from the quote asset. */
  settle?: string;
  /** Expiry for dated contracts and options. Absent on perpetuals and spot. */
  expiry?: IsoInstant;
  normalised: string;
}

/**
 * One tradable market, as the provider describes it plus as we describe it.
 *
 * The precision and size fields are here because they are the only honest way to
 * round. A quantity printed to eight decimals when the market trades in whole
 * units reads as a bug to the trader, and a price rounded to two decimals is
 * wrong for anything quoted in satoshis. Where a provider does not publish a
 * figure the field is null and the caller keeps the full precision rather than
 * guessing a scale.
 */
export interface Instrument extends SymbolParts {
  /** Verbatim, exactly as the provider spells it, including any broker suffix. */
  providerSymbol: string;
  /** How many units of the base asset one contract represents. Null for spot. */
  contractSize: number | null;
  /** Decimal places the provider quotes prices to. */
  pricePrecision: number | null;
  /** Decimal places the provider accepts quantities in. */
  quantityPrecision: number | null;
  minQuantity: number | null;
  /** Whether the market is currently listed and tradable, where the provider says. */
  active: boolean;
  raw: unknown;
}

/**
 * How every entity that references a market references it.
 *
 * Both strings are carried on the row rather than joined from `Instrument` at read
 * time, because the instrument list is a live view of what the provider lists
 * today and a fill from eighteen months ago may name a market that has since been
 * delisted. A history that cannot render its own delisted symbols is a history
 * with holes in it.
 *
 * The rest of `SymbolParts` is deliberately not repeated here. `base` and `quote`
 * on a hundred thousand execution rows is duplication the instrument table already
 * holds, and grouping by `symbol` answers every question grouping by `base` would.
 */
export interface SymbolRef {
  providerSymbol: string;
  /** The `normalised` form from `SymbolParts`, or `providerSymbol` when nothing could be derived. */
  symbol: string;
  instrumentKind: InstrumentKind;
}

/* ------------------------------------------------------------------ */
/* Orders — intent                                                     */
/* ------------------------------------------------------------------ */

/**
 * Every order type ends in `"other"` rather than in a guess.
 *
 * Providers have dozens between them — trailing stops, iceberg orders, OCO legs,
 * conditional market-if-touched. Mapping an unrecognised one onto `"market"`
 * because it had no price would tell the trader something untrue about their own
 * order, and `raw` holds the provider's word for it either way.
 */
export type OrderType =
  | "market"
  | "limit"
  | "stop"
  | "stopLimit"
  | "takeProfit"
  | "takeProfitLimit"
  | "trailingStop"
  | "other";

/**
 * `"unknown"` is a legitimate status, not a failure to try. Some providers report
 * a historical order with no status field at all, and inferring `"filled"` from a
 * non-zero filled quantity would mislabel a partially filled order that was then
 * cancelled — a distinction that matters when the trader is asking why they got
 * half a position.
 */
export type OrderStatus =
  | "pending"
  | "open"
  | "partiallyFilled"
  | "filled"
  | "cancelled"
  | "rejected"
  | "expired"
  | "unknown";

/** `GTX` is post-only under Binance's name for it; the others are the usual four. */
export type TimeInForce = "GTC" | "IOC" | "FOK" | "GTD" | "GTX" | "unknown";

/**
 * One order as the trader placed it, whether or not it ever filled.
 *
 * Orders are stored alongside executions rather than derived from them because
 * they answer a different question. Executions say what happened; orders say what
 * was asked for, and the gap between the two — a limit that never filled, an
 * average fill price worse than the limit, a stop that triggered — is where a lot
 * of a trader's actual losses live.
 */
export interface Order extends SymbolRef {
  /** The provider's order id. Unique per account, which is what makes the upsert idempotent. */
  externalId: string;
  /** The id the client supplied when placing it, when the provider echoes one back. */
  clientOrderId: string | null;
  side: Side;
  type: OrderType;
  status: OrderStatus;
  /** Ordered size, in whole units of the base asset or in contracts. Always positive. */
  quantity: number;
  /** How much of `quantity` has filled. Zero on an untouched order. */
  filledQuantity: number;
  /** The limit price. Null on a market order, which by definition has none. */
  price: number | null;
  /** Volume-weighted average fill price, when the provider reports it. */
  averagePrice: number | null;
  /** Trigger price for stops and take-profits. */
  stopPrice: number | null;
  timeInForce: TimeInForce;
  /** Null where the provider does not expose the flag rather than false. */
  reduceOnly: boolean | null;
  postOnly: boolean | null;
  /** On hedge-mode providers, which side of the book the order acts on. */
  positionSide: PositionSide | null;
  placedAt: IsoInstant;
  /** Last change the provider recorded — the fill, the cancellation, the expiry. */
  updatedAt: IsoInstant | null;
  raw: unknown;
}

/* ------------------------------------------------------------------ */
/* Executions — what actually happened                                 */
/* ------------------------------------------------------------------ */

/**
 * Which side of the spread the fill was on, and therefore which fee schedule
 * applied. `"unknown"` where the provider does not say, which is common on
 * broker feeds and on older exchange history.
 */
export type Liquidity = "maker" | "taker" | "unknown";

/**
 * One fill.
 *
 * This is the atomic record of the whole system and the one an analytics layer
 * should be built on, because it is the only entity every provider agrees exists.
 * A "trade" in the product sense — an entry paired with an exit, with a realised
 * result — is derived from these, and deriving it is deliberately not the
 * adapter's job: MetaTrader pairs deals by position id, Binance has no positions
 * on spot at all, and a provider-specific pairing rule buried in six adapters is
 * six places for the same bug.
 *
 * `side` is the side of *this fill*. A sell closing a long is `"sell"` here and
 * changes nothing about the position's `"long"`.
 */
export interface Execution extends SymbolRef {
  /** The provider's fill id — its trade id, exec id or deal id. */
  externalId: string;
  orderExternalId: string | null;
  /** The provider's position id, where it has the concept. Nulls on spot. */
  positionExternalId: string | null;
  side: Side;
  /** Filled size in whole units of the base asset or in contracts. Always positive. */
  quantity: number;
  price: number;
  /** Notional in the quote asset, when the provider gives it rather than making us multiply. */
  quoteQuantity: number | null;
  /**
   * The fee, signed negative when it cost the trader. A rebate on a maker fill is
   * positive, which is the whole reason this is signed rather than an absolute
   * amount with a separate flag.
   */
  fee: number;
  /** Always present when `fee` is non-zero. Frequently not the quote asset. */
  feeCurrency: string;
  liquidity: Liquidity;
  /** Realised result the provider attributed to this fill, where it does. */
  realisedPnl: number | null;
  executedAt: IsoInstant;
  raw: unknown;
}

/* ------------------------------------------------------------------ */
/* Positions and balances — the present tense                          */
/* ------------------------------------------------------------------ */

export type MarginMode = "cross" | "isolated" | "unknown";

/**
 * Open exposure, at the moment it was read.
 *
 * `quantity` is always positive and `side` carries the direction. Providers
 * disagree here — Binance's USD-M futures signs `positionAmt` negative for a
 * short, Bybit uses a separate side field, MetaTrader has a type enum — and
 * allowing a signed quantity through would mean every consumer has to know which
 * convention produced the row. One convention, enforced here, and the adapter does
 * the conversion where the provider's own documentation is in front of it.
 *
 * Positions are a snapshot and not history. They are overwritten on every sync
 * rather than appended, because a position's identity on most providers is
 * (account, symbol, side) and yesterday's reading of the same position is not a
 * separate position. What survives as history is the executions that built it.
 */
export interface Position extends SymbolRef {
  /**
   * The provider's position id where it has one, null where a position is
   * identified only by symbol and side. The persistence key handles both — see
   * `dedupeKey()` in `core/normalise.ts`.
   */
  externalId: string | null;
  side: PositionSide;
  /** Size held, in whole units of the base asset or in contracts. Never negative. */
  quantity: number;
  entryPrice: number | null;
  markPrice: number | null;
  liquidationPrice: number | null;
  unrealisedPnl: number | null;
  /** Realised so far on this position, where the provider tracks it per position. */
  realisedPnl: number | null;
  leverage: number | null;
  marginMode: MarginMode;
  /** Margin currently committed, in the account's currency. */
  margin: number | null;
  openedAt: IsoInstant | null;
  updatedAt: IsoInstant | null;
  raw: unknown;
}

/**
 * One asset's balance in one account.
 *
 * `total` is read from the provider where the provider reports it rather than
 * computed as `free + locked`, because on several exchanges it is not that sum:
 * unrealised futures profit, cross-margin collateral and pending withdrawals all
 * land in a wallet total without appearing in either component. Computing it would
 * disagree with the figure the trader sees on the exchange's own screen, and they
 * would be right and we would be wrong.
 */
export interface Balance {
  /** The asset code as the provider spells it, uppercased. "USDT", "BTC", "EUR". */
  asset: string;
  free: number;
  locked: number;
  total: number;
  raw: unknown;
}

/**
 * The account header — what the connection card shows, refreshed on every sync.
 *
 * The same five fields the legacy `broker/shared.ts` snapshot carries, plus the
 * margin figures that only make sense on a leveraged account, plus the instant it
 * was read. `brokerName` is `providerName` here because half of these are not
 * brokers.
 *
 * Every figure is nullable and that is not laziness. cTrader can report a balance
 * but not equity without a live price stream, and reporting the balance twice
 * under two labels would tell the trader they had no floating loss when they might
 * have a large one.
 */
export interface AccountSnapshot {
  providerName: string;
  currency: string;
  balance: number | null;
  equity: number | null;
  leverage: number | null;
  marginUsed: number | null;
  marginFree: number | null;
  unrealisedPnl: number | null;
  observedAt: IsoInstant;
  raw?: unknown;
}

/* ------------------------------------------------------------------ */
/* Transactions — everything that moved money and was not a fill       */
/* ------------------------------------------------------------------ */

export type TransactionStatus = "pending" | "completed" | "failed" | "cancelled" | "unknown";

/** What every transaction carries regardless of kind. */
interface TransactionBase {
  /** The provider's id for the movement. Unique per account. */
  externalId: string;
  /**
   * Signed: negative when value left the trader. A withdrawal, a funding payment
   * paid and a fee are all negative; a deposit, funding received and a rebate are
   * positive. This is the field the balance reconciles against, so an unsigned
   * amount here makes the whole ledger unusable.
   */
  amount: number;
  asset: string;
  occurredAt: IsoInstant;
  status: TransactionStatus;
  /** A sentence for the trader, when the provider offers one. "" when it does not. */
  description: string;
  raw: unknown;
}

/**
 * A movement of value that was not a fill.
 *
 * A discriminated union rather than one wide interface with a `kind` field,
 * because the per-kind fields are genuinely disjoint and mixing them lets real
 * mistakes through: `fundingRate` is meaningless on a deposit, a `txId` is
 * meaningless on a funding payment, and a reconciler that read either off the
 * wrong kind would silently compare nothing to nothing. Narrowing on `kind` makes
 * that a compile error instead.
 *
 * The nine kinds are the union of what the six providers actually report. Anything
 * a provider reports that does not fit is `adjustment` with the provider's own
 * wording in `description` — never dropped, because a movement missing from the
 * ledger is a balance that will not reconcile and no way to find out why.
 */
export type Transaction =
  | (TransactionBase & {
      kind: "deposit";
      /** The chain a crypto deposit arrived on. Null for fiat and for brokers. */
      network: string | null;
      txId: string | null;
    })
  | (TransactionBase & {
      kind: "withdrawal";
      network: string | null;
      txId: string | null;
      /** Withdrawal fees are charged separately from the amount on most providers. */
      fee: number | null;
      feeCurrency: string | null;
    })
  | (TransactionBase & {
      kind: "funding";
      providerSymbol: string;
      symbol: string;
      /** The rate applied, as a fraction. Null where only the payment is reported. */
      fundingRate: number | null;
    })
  | (TransactionBase & {
      kind: "fee";
      /** Present when the fee belongs to a market — a settlement or delivery fee. */
      providerSymbol: string | null;
      symbol: string | null;
    })
  | (TransactionBase & {
      kind: "interest";
      /** Margin borrowing interest is charged per borrowed asset, not per market. */
      providerSymbol: string | null;
      symbol: string | null;
    })
  | (TransactionBase & {
      kind: "realisedPnl";
      providerSymbol: string;
      symbol: string;
      positionExternalId: string | null;
    })
  | (TransactionBase & { kind: "rebate" })
  | (TransactionBase & {
      kind: "transfer";
      /**
       * The account ids either side of an internal move, in the provider's terms
       * ("SPOT", "UMFUTURE", a portfolio uuid). Both null when the provider only
       * says a transfer happened.
       */
      fromAccount: string | null;
      toAccount: string | null;
    })
  | (TransactionBase & { kind: "adjustment" });

/** The nine kinds, derived from the union so the two can never drift apart. */
export type TransactionKind = Transaction["kind"];

/* ------------------------------------------------------------------ */
/* Verification and reconciliation                                     */
/* ------------------------------------------------------------------ */

/**
 * What a provider says a key is allowed to do.
 *
 * This exists to enforce hard rule 4 — read-only — at connect time rather than by
 * promising it in a comment. Where a provider exposes the flags (Binance's
 * `enableWithdrawals`, Bybit's key info, OKX's permissions string, Coinbase's
 * scopes) a key carrying withdrawal rights is refused or loudly warned about,
 * because a trader pasting a full-access key into an analytics app is a mistake
 * worth interrupting them over.
 *
 * `introspected` is false when the provider offers no way to ask. That is not the
 * same as "no withdrawal permission" and the UI must not render it as if it were:
 * MetaApi has one account-wide token with no scopes at all, so the honest answer
 * there is "we cannot tell, and here is what to do instead".
 */
export interface KeyPermissions {
  read: boolean;
  /** Null means the provider does not expose the flag. */
  trade: boolean | null;
  withdraw: boolean | null;
  transfer: boolean | null;
  /** The provider's own scope strings, verbatim, for the audit trail. */
  scopes: string[];
  introspected: boolean;
}

/**
 * The result of checking a credential without syncing anything.
 *
 * Returned by `verify()` and by the `verify` action. Nothing is persisted before
 * this succeeds: a connection row created from an unverified key is a row that
 * will sit in `error` forever and that the trader will have to work out how to
 * delete.
 *
 * `warnings` are sentences, and they are separate from failure on purpose. A key
 * that can trade but not withdraw is usable and worth a warning; a key that can
 * withdraw is a refusal. Collapsing the two would either block usable keys or
 * accept dangerous ones.
 */
export interface VerifyResult {
  ok: boolean;
  accounts: ProviderAccount[];
  warnings: string[];
  permissions: KeyPermissions;
  /** What the provider calls itself for this account, if it says. */
  providerName: string | null;
  /**
   * Our clock minus the provider's, in milliseconds, where the provider serves its
   * time. Worth knowing before the first signed request rather than after: most
   * exchanges reject a signature whose timestamp drifts more than a few seconds,
   * and "signature invalid" sends whoever is debugging it to the signing code
   * instead of to the clock.
   */
  serverTimeSkewMs: number | null;
}

/**
 * One thing that was checked when reconciling stored data against the provider.
 *
 * `name` is a free string rather than a union because the sync engine owns the
 * checks and adding one should not require editing this file. Nothing branches on
 * it — the report is rendered as a list — so a typo costs a label, not behaviour.
 */
export interface ReconciliationCheck {
  name: string;
  status: "ok" | "warning" | "mismatch" | "skipped";
  /** A sentence explaining the result to a trader, not a log line. */
  detail: string;
  expected: number | null;
  actual: number | null;
  asset?: string;
}

/**
 * Whether what we stored still matches what the provider says.
 *
 * Reconciliation is a first-class action rather than a debugging aid because the
 * failure it catches is silent. A dropped page during a backfill, a provider that
 * quietly changed a field's scale, a window that missed a late-booked funding
 * payment — all of them leave a history that looks complete. Counting the rows and
 * comparing the balance is the only way to notice, and a trader deciding whether
 * to trust their own numbers deserves to be told.
 */
export interface ReconciliationReport {
  accountExternalId: string;
  generatedAt: IsoInstant;
  window: SyncWindow;
  checks: ReconciliationCheck[];
  /** True when no check came back `mismatch`. Warnings do not fail a report. */
  ok: boolean;
  /** A sentence summarising the above, for the card that shows it. */
  summary: string;
}
