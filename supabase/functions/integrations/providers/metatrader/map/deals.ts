/**
 * Deals — MetaTrader's fills, and also its deposits, swaps, taxes and dividends.
 *
 * This is the fork that makes MetaTrader unlike any exchange adapter in this
 * codebase. `GET /history-deals/time/...` does not return trades. It returns every
 * row MetaTrader wrote to the account's history in the window, and only two of the
 * eighteen `type` values are fills. The other sixteen are money movements: the
 * trader's deposit, their withdrawal, the broker's daily commission sweep, a swap
 * rollover, a dividend on a share CFD, a tax, a correction the dealing desk made by
 * hand. On an exchange those live behind four separate endpoints. Here they are
 * interleaved in one array, sorted by time, sharing an id space with the fills.
 *
 * So this module returns two collections from one input, and every one of the
 * eighteen types is handled. That is not completeness for its own sake: `balance`
 * on the account header is the broker's arithmetic over all eighteen, so a type
 * dropped on the floor is a ledger that will not reconcile against the header and no
 * way to see which row is missing.
 *
 * WHAT IS DELIBERATELY NOT DONE HERE
 * Deals are not paired into trades. MT records a round turn as at least two deals
 * sharing a `positionId`, and pairing them is a rule that belongs in one place for
 * all providers rather than in this file — `core/types.ts` says so explicitly on
 * `Execution`. The pairing key is preserved (`positionExternalId`) and that is this
 * module's whole contribution to it.
 */

import type { Execution, IsoInstant, Transaction, TransactionStatus } from "../../../core/types.ts";
import type { MetaApiDeal, MetaApiSymbolSpecification, MetaTraderPlatform } from "../payloads.ts";
import { isoOr, magnitude, num, numOr, text } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";

/** What a deal cannot be mapped without, and what the caller already knows. */
export interface DealMapContext {
  /**
   * Taken as an argument rather than read from `deal.platform`, even though deals
   * carry it. Positions do not carry it, orders on some brokers' G1 bridges omit it,
   * and an adapter whose behaviour depends on which payload happened to include the
   * field is an adapter that behaves differently on the same account depending on
   * which endpoint was called. One source, passed down.
   */
  platform: MetaTraderPlatform;
  /**
   * The account's deposit currency, from `account-information`. Every money figure
   * on a deal — `profit`, `commission`, `swap` — is denominated in it, and none of
   * them says so. Without this, a fee is a number with no unit.
   */
  accountCurrency: string;
  /** Cached symbol specifications, when the caller has them. Never fetched here. */
  specs?: Map<string, MetaApiSymbolSpecification>;
}

/** Both collections a page of deals produces. */
export interface MappedDeals {
  executions: Execution[];
  transactions: Transaction[];
}

/** The two deal types that are fills. Everything else moves money without trading. */
const TRADE_TYPES = new Set(["DEAL_TYPE_BUY", "DEAL_TYPE_SELL"]);

/**
 * The commission-sweep types, all of which are a charge and none of which belongs to
 * a market. MT brokers use whichever of the five their back office is configured for.
 */
const COMMISSION_TYPES = new Set([
  "DEAL_TYPE_COMMISSION",
  "DEAL_TYPE_COMMISSION_DAILY",
  "DEAL_TYPE_COMMISSION_MONTHLY",
  "DEAL_TYPE_COMMISSION_AGENT_DAILY",
  "DEAL_TYPE_COMMISSION_AGENT_MONTHLY",
]);

/** Every deal in a page, split into fills and movements. */
export function mapDeals(deals: readonly MetaApiDeal[], context: DealMapContext): MappedDeals {
  const executions: Execution[] = [];
  const transactions: Transaction[] = [];

  for (const deal of deals) {
    const mapped = mapDeal(deal, context);
    if (mapped.execution) executions.push(mapped.execution);
    transactions.push(...mapped.transactions);
  }

  return { executions, transactions };
}

/** One deal. At most one execution, and zero or more movements alongside it. */
export function mapDeal(
  deal: MetaApiDeal,
  context: DealMapContext,
): { execution: Execution | null; transactions: Transaction[] } {
  const type = deal.type ?? "";

  if (TRADE_TYPES.has(type)) {
    return {
      execution: toExecution(deal, context),
      transactions: swapTransactions(deal, context),
    };
  }

  return { execution: null, transactions: toTransactions(deal, context) };
}

/* ------------------------------------------------------------------ */
/* Fills                                                               */
/* ------------------------------------------------------------------ */

/**
 * A `DEAL_TYPE_BUY` or `DEAL_TYPE_SELL` as a FortaFlow execution.
 *
 * Four decisions here are worth stating, because each of them is a place a
 * reasonable-looking alternative would corrupt real numbers.
 *
 * QUANTITY IS IN LOTS, NOT UNITS. MetaTrader denominates volume in lots and a lot is
 * a contract whose size is a property of the symbol — 100,000 EUR for a standard
 * forex lot, 100 ounces for gold, 1 share for a share CFD, and 0.01 lots is a real
 * and common size. `Execution.quantity` is documented as "whole units of the base
 * asset **or in contracts**", and lots are the contract. Multiplying by
 * `contractSize` to reach units was the alternative and was rejected: it needs a
 * specification the history endpoint does not provide, it silently reports 0 for a
 * symbol whose spec could not be fetched, and it makes the number in FortaFlow
 * disagree with the number on the trader's own MT4 terminal, where they are right and
 * we are wrong. `Instrument.contractSize` carries the conversion for anyone who
 * needs units.
 *
 * FEE IS COMMISSION ONLY. MetaTrader signs `commission` negative when it charged the
 * trader, which is already FortaFlow's convention, so it passes through unchanged.
 * `swap` is *not* added to it — see `swapTransactions` below.
 *
 * QUOTE QUANTITY IS NULL. `core/types.ts` specifies it as the notional "when the
 * provider gives it rather than making us multiply". MetaApi does not give it, and
 * `volume * price` is not a notional in the quote asset for anything except a
 * contract-size-1 instrument. Null is the honest answer.
 *
 * LIQUIDITY IS ALWAYS UNKNOWN. MetaTrader has no maker/taker concept — a retail
 * broker fills from its own book — and there is no field to read it from.
 */
function toExecution(deal: MetaApiDeal, context: DealMapContext): Execution {
  const providerSymbol = deal.symbol ?? "";
  const executedAt = dealTime(deal);

  return {
    ...symbolRef(providerSymbol, context.specs),
    externalId: deal.id,
    orderExternalId: deal.orderId ?? null,
    /**
     * MT5 gives every deal the ticket of the position it belongs to, which is what
     * makes a round turn reconstructible. On MT4 the field is not documented at all;
     * MetaApi's MT4 bridge emulates the deal model over MT4's order-per-position
     * history, and where it leaves `positionId` blank the order id is the closest
     * thing MT4 has to a position identity — in MT4 an open order *is* the position
     * and its ticket identifies both. So MT4 falls back to `orderId` rather than to
     * null, because null here would make every MT4 round turn unpairable.
     */
    positionExternalId: positionIdFor(deal, context.platform),
    side: deal.type === "DEAL_TYPE_SELL" ? "sell" : "buy",
    quantity: magnitude(deal.volume),
    price: numOr(deal.price, 0),
    quoteQuantity: null,
    fee: numOr(deal.commission, 0),
    feeCurrency: context.accountCurrency,
    liquidity: "unknown",
    realisedPnl: num(deal.profit),
    executedAt,
    raw: deal,
  };
}

/**
 * MT4's fallback for the position id, and MT5's straight read.
 *
 * Split out and named so that the one behavioural MT4/MT5 branch in the fill path is
 * a function with a test rather than a `??` buried in an object literal.
 */
export function positionIdFor(deal: MetaApiDeal, platform: MetaTraderPlatform): string | null {
  if (deal.positionId) return deal.positionId;
  if (platform === "mt4" && deal.orderId) return deal.orderId;
  return null;
}

/** The instant a deal happened, falling back to the epoch only if MetaApi omits it. */
const dealTime = (deal: MetaApiDeal): IsoInstant => isoOr(deal.time, "1970-01-01T00:00:00.000Z");

/* ------------------------------------------------------------------ */
/* Movements                                                           */
/* ------------------------------------------------------------------ */

/**
 * A deal's swap, as its own `funding` transaction.
 *
 * Folding swap into `Execution.fee` was the obvious alternative and it destroys
 * information the trader needs. Swap is financing on a held position, charged nightly
 * and triple on Wednesdays; commission is a transaction cost paid per fill. A carry
 * trader's entire edge is the swap and a scalper's entire cost is the commission, and
 * one column holding both cannot answer either question. FortaFlow already has the
 * right home for it — `Transaction` of kind `funding`, which is what the exchange
 * adapters put a perpetual's funding payment in, and swap is the same economic thing
 * under a broker's name for it.
 *
 * The id is suffixed rather than reusing the deal's, because the deal id is already
 * the execution's `externalId` and the two rows live in different tables keyed the
 * same way. `:swap` is stable, which is what keeps the upsert idempotent across syncs.
 */
function swapTransactions(deal: MetaApiDeal, context: DealMapContext): Transaction[] {
  const swap = num(deal.swap);
  if (swap === null || swap === 0) return [];

  const providerSymbol = deal.symbol ?? "";
  const ref = symbolRef(providerSymbol, context.specs);

  return [
    {
      kind: "funding",
      externalId: `${deal.id}:swap`,
      amount: swap,
      asset: context.accountCurrency,
      occurredAt: dealTime(deal),
      status: COMPLETED,
      description: providerSymbol ? `Swap on ${providerSymbol}` : "Swap",
      providerSymbol,
      symbol: ref.symbol,
      /**
       * MetaTrader charges swap as an amount and never publishes the rate it applied.
       * `swapLong`/`swapShort` on the symbol specification are today's configured
       * rates, not the rate used on a deal eighteen months ago, so reading them here
       * would attach a plausible and wrong number to a historical row.
       */
      fundingRate: null,
      raw: deal,
    },
  ];
}

/** Every deal is `completed` by the time it appears in history; MT has no pending. */
const COMPLETED: TransactionStatus = "completed";

/**
 * The sixteen non-fill deal types, as movements.
 *
 * The mapping is stated per type rather than defaulted, and the default is
 * `adjustment` carrying MetaApi's own type string in the description — which is what
 * `core/types.ts` prescribes for anything that does not fit, and which means a
 * nineteenth deal type MetaApi adds tomorrow lands in the ledger with its name
 * attached instead of vanishing.
 */
function toTransactions(deal: MetaApiDeal, context: DealMapContext): Transaction[] {
  const type = deal.type ?? "";
  const amount = numOr(deal.profit, 0);
  const base = {
    externalId: deal.id,
    amount,
    asset: context.accountCurrency,
    occurredAt: dealTime(deal),
    status: COMPLETED,
    description: describe(deal, type),
    raw: deal,
  };

  // A balance operation is a deposit or a withdrawal and MetaTrader does not say
  // which — the sign of `profit` is the only signal, and it is the same signal on
  // both platforms. Zero is neither, and is recorded as an adjustment rather than as
  // a deposit of nothing.
  if (type === "DEAL_TYPE_BALANCE") {
    if (amount > 0) return [{ ...base, kind: "deposit", network: null, txId: null }];
    if (amount < 0) {
      return [
        { ...base, kind: "withdrawal", network: null, txId: null, fee: null, feeCurrency: null },
      ];
    }
    return [{ ...base, kind: "adjustment" }];
  }

  if (COMMISSION_TYPES.has(type) || type === "DEAL_TYPE_CHARGE" || type === "DEAL_TAX") {
    // A charge that belongs to no market: the symbol is absent on all five commission
    // sweep types, so the market fields are null rather than "".
    return [{ ...base, kind: "fee", providerSymbol: null, symbol: null }];
  }

  if (type === "DEAL_TYPE_INTEREST") {
    return [{ ...base, kind: "interest", providerSymbol: null, symbol: null }];
  }

  // Credit, bonus, correction, dividend, franked dividend and the two cancelled-deal
  // markers are all the broker moving the balance for a reason FortaFlow has no kind
  // for, and each is economically different from the others — credit is not the
  // trader's money, a correction usually is, a dividend is income on a share CFD.
  // `adjustment` with the provider's wording is the honest record; inventing a kind
  // per broker practice would be a taxonomy nobody could reconcile against.
  return [{ ...base, kind: "adjustment" }];
}

/**
 * A sentence for the trader, preferring the broker's own comment.
 *
 * `brokerComment` is what the trader would see in their terminal, so it wins;
 * `comment` is MetaApi's normalised copy. When both are empty the deal type is used,
 * with its `DEAL_TYPE_` prefix stripped and underscores turned into spaces, because
 * "COMMISSION AGENT DAILY" is at least readable where `DEAL_TYPE_...` is not.
 */
function describe(deal: MetaApiDeal, type: string): string {
  const comment = text(deal.brokerComment) || text(deal.comment);
  if (comment) return comment;
  if (!type) return "";
  const words = type
    .replace(/^DEAL_(TYPE_)?/, "")
    .replace(/_/g, " ")
    .trim();
  if (type === "DEAL_TYPE_BUY_CANCELED" || type === "DEAL_TYPE_SELL_CANCELED") {
    // The broker cancelled an already-executed deal and zeroed its result. No
    // execution is emitted for it — a phantom fill in the history would be worse than
    // a movement of zero — but the row is kept so the audit trail shows it happened.
    return `${words} (broker cancelled an executed deal)`;
  }
  return words;
}
