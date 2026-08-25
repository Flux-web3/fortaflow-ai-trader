/**
 * Deals — MetaTrader's fills, and also its deposits, swaps, taxes and dividends.
 *
 * This is the fork that makes MetaTrader unlike any exchange adapter in this codebase.
 * `history_deals_get(from, to)` does not return trades. It returns every row MetaTrader wrote
 * to the account's history in the window, and only two of the eighteen `type` values are fills.
 * The other sixteen are money movements: the trader's deposit, their withdrawal, the broker's
 * daily commission sweep, a swap rollover, a dividend on a share CFD, a tax, a correction the
 * dealing desk made by hand. On an exchange those live behind four separate endpoints. Here
 * they are interleaved in one array, sorted by time, sharing an id space with the fills.
 *
 * So this module returns two collections from one input, and every one of the eighteen types is
 * handled. That is not completeness for its own sake: `balance` on the account header is the
 * broker's arithmetic over all eighteen, so a type dropped on the floor is a ledger that will
 * not reconcile against the header and no way to see which row is missing.
 *
 * THE EIGHTEEN ARE NOW CHECKABLE, WHICH THEY WERE NOT BEFORE
 * Under MetaApi the count in the paragraph above was read off a vendor's documentation.
 * `MT5_DEAL_TYPES` in `payloads.ts` now lists all eighteen as values, transcribed from
 * `connector/fortaflow_connector/enums/deals.py`, which is the table the connector actually
 * widens with — so a test can assert that every name the connector can emit reaches a branch
 * here rather than the default. Note the spelling trap the two lists share deliberately:
 * `ENUM_DEAL_TYPE`'s last three members drop the `TYPE_` infix (`DEAL_DIVIDEND`,
 * `DEAL_DIVIDEND_FRANKED`, `DEAL_TAX`), so the comparisons below are not uniform and must not
 * be tidied into uniformity.
 *
 * ONE NEW FIELD, WHICH METAAPI DID NOT SERVE
 * `DEAL_FEE` is a charge MT5 books separately from `DEAL_COMMISSION`, and the terminal reports
 * it where MetaApi's deal object had no slot for it at all. It is folded into the execution's
 * fee — see `executionFee()`, which is the one place in this file where an unverified
 * assumption is being made and says so.
 *
 * WHAT IS DELIBERATELY NOT DONE HERE
 * Deals are not paired into trades. MT records a round turn as at least two deals sharing a
 * `positionId`, and pairing them is a rule that belongs in one place for all providers rather
 * than in this file — `core/types.ts` says so explicitly on `Execution`. The pairing key is
 * preserved (`positionExternalId`) and that is this module's whole contribution to it. The
 * pairing algorithm itself is preserved, uncalled, in `../trades.ts`.
 */

import type { Execution, IsoInstant, Transaction, TransactionStatus } from "../../../core/types.ts";
import type { ConnectorDeal } from "../payloads.ts";
import { isoOr, magnitude, num, numOr, text } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";

/** What a deal cannot be mapped without, and what the caller already knows. */
export interface DealMapContext {
  /**
   * The account's deposit currency, from `account_info()`. Every money figure on a deal —
   * `profit`, `commission`, `swap`, `fee` — is denominated in it, and none of them says so.
   * Without this, a fee is a number with no unit.
   */
  accountCurrency: string;
  /**
   * `platform` and `specs` are both gone from this context.
   *
   * `platform` selected the MT4 branch in `positionIdFor()`, which is deleted along with the
   * rest of the platform switching in this directory: the connector is built on MetaQuotes'
   * own `MetaTrader5` package, which cannot attach to an MT4 terminal, so `metatrader4` is
   * absent from `MODULES` and there is no second payload shape to accommodate.
   *
   * `specs` was a cache of MetaApi symbol specifications, used to split a provider symbol
   * into base and quote. The connector sends no symbol specifications at all — there is no
   * `symbols` block on the wire — so `symbols.ts` derives the split from the symbol name
   * alone and the parameter has nothing to pass.
   */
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

/**
 * The two dividend types. Note the missing `TYPE_` infix — that is MetaQuotes' spelling.
 *
 * A franked dividend is an Australian tax construct: the dividend arrives with a credit for
 * company tax already paid on it. Economically it is still a dividend, and the distinction
 * matters to the trader's tax return rather than to their trading record, so both map the same
 * way and `raw.type` keeps which one it was.
 */
const DIVIDEND_TYPES = new Set(["DEAL_DIVIDEND", "DEAL_DIVIDEND_FRANKED"]);

/** Every deal in a page, split into fills and movements. */
export function mapDeals(deals: readonly ConnectorDeal[], context: DealMapContext): MappedDeals {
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
  deal: ConnectorDeal,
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
 * Four decisions here are worth stating, because each of them is a place a reasonable-looking
 * alternative would corrupt real numbers.
 *
 * QUANTITY IS IN LOTS, NOT UNITS. MetaTrader denominates volume in lots and a lot is a contract
 * whose size is a property of the symbol — 100,000 EUR for a standard forex lot, 100 ounces for
 * gold, 1 share for a share CFD, and 0.01 lots is a real and common size. `Execution.quantity`
 * is documented as "whole units of the base asset **or in contracts**", and lots are the
 * contract. Multiplying by `contractSize` to reach units was the alternative and was rejected:
 * it makes the number in FortaFlow disagree with the number on the trader's own terminal, where
 * they are right and we are wrong. That objection stood under MetaApi and it has since been
 * joined by a harder one — the connector sends no symbol specifications, so there is no
 * `contractSize` on this side to multiply by. `Instrument.contractSize` is null for every
 * MetaTrader instrument for the same reason, so nothing downstream can undo the multiplication
 * either. Lots it is, and lots is what the terminal shows.
 *
 * QUOTE QUANTITY IS NULL. `core/types.ts` specifies it as the notional "when the provider gives
 * it rather than making us multiply". The terminal does not give it, and `volume * price` is not
 * a notional in the quote asset for anything except a contract-size-1 instrument. Null is the
 * honest answer.
 *
 * LIQUIDITY IS ALWAYS UNKNOWN. MetaTrader has no maker/taker concept — a retail broker fills
 * from its own book — and there is no field to read it from.
 *
 * SWAP IS NOT IN THE FEE. See `swapTransactions()` below; it becomes its own row.
 */
function toExecution(deal: ConnectorDeal, context: DealMapContext): Execution {
  const providerSymbol = deal.symbol;
  const executedAt = dealTime(deal);

  return {
    ...symbolRef(providerSymbol),
    /**
     * `DEAL_TICKET`, and it has to be this rather than `DEAL_EXTERNAL_ID`.
     *
     * The ingest path has already written these rows and keyed them: `connector/ingest-rows.ts`
     * sets `provider_executions.external_id` to the deal's `ticket`, falling back to
     * `externalId` only when there is no ticket — which the guard in `payloads.ts` makes
     * impossible, since it refuses a deal without one. The adapter reads back what that path
     * wrote, so the two must agree on the key or every sync inserts a second copy of every
     * fill beside the connector's.
     *
     * `DEAL_EXTERNAL_ID` is the id the deal has in the exchange's own system, which is empty
     * on every retail broker that fills from its own book. It stays in `raw`, where an
     * exchange-executed account can be reconciled against a venue statement with it.
     */
    externalId: deal.ticket,
    /** `DEAL_ORDER`. Null on a balance operation, which no order produced. */
    orderExternalId: deal.order,
    /**
     * `DEAL_POSITION_ID`, read straight through. This is what makes a round turn
     * reconstructible: MT5 stamps every deal with the ticket of the position it belongs to,
     * so the entry deal and every closing deal share one value.
     *
     * The MT4 fallback that used to live here — and the exported `positionIdFor()` that held
     * it — are deleted. It substituted the order id when `positionId` was blank, because
     * MetaApi's MT4 bridge emulated the deal model over MT4's order-per-position history and
     * an MT4 order ticket identifies both. There is no MT4 payload any more, and on MT5 a
     * blank `positionId` means a deal that belongs to no position (a deposit, a commission
     * sweep) where substituting an order id would invent a pairing key.
     */
    positionExternalId: deal.positionId,
    side: deal.type === "DEAL_TYPE_SELL" ? "sell" : "buy",
    quantity: magnitude(deal.volume),
    price: numOr(deal.price, 0),
    quoteQuantity: null,
    fee: executionFee(deal),
    feeCurrency: context.accountCurrency,
    liquidity: "unknown",
    realisedPnl: num(deal.profit),
    executedAt,
    raw: deal,
  };
}

/**
 * `DEAL_COMMISSION` and `DEAL_FEE` as one signed cost.
 *
 * Two charges, one column, because both are transaction costs booked at the moment of the fill
 * and `Execution.fee` is the column for exactly that. This is the opposite call from `swap`
 * below, and the difference is not arbitrary: swap is financing on a position held overnight,
 * so a carry trader's edge lives in it and it has to be separable, whereas `DEAL_FEE` is
 * charged per deal at deal time alongside the commission and separating it would understate the
 * cost of every fill for any consumer reading this column.
 *
 * `commission` passes through with its sign intact. MetaTrader signs it negative when it
 * charged the trader, which is already FortaFlow's convention, and it can legitimately be
 * positive — some brokers book an introducing-broker rebate as positive commission, which is
 * precisely the case `Execution.fee` is documented as signed for.
 *
 * ================= THE SIGN OF `DEAL_FEE` IS UNVERIFIED =================
 * `fee` is subtracted as a magnitude rather than added with its own sign, and that is an
 * assumption. MQL5 describes `DEAL_FEE` as a fee for making a deal charged immediately after
 * performing it, and nobody on this project has read one out of a live terminal to see whether
 * it arrives negative like `commission` or positive as a bare amount. Both conventions exist in
 * MT5's own structures.
 *
 * `-Math.abs()` is the reading that is right about the *magnitude* under both conventions and
 * wrong only in the case where a broker reports a negative `DEAL_FEE` meaning a credit back to
 * the trader. Adding the raw value instead would be wrong in a worse way: under the
 * positive-when-charged convention a charge would *reduce* the recorded cost, and on a fill
 * where the fee exceeded the commission it would flip the column's sign and report a cost as a
 * rebate. A wrong magnitude on a hypothetical credit is recoverable from `raw.fee`; a silently
 * netted cost is not distinguishable from a real one.
 *
 * WHAT WOULD SETTLE IT: one fill on a broker that charges `DEAL_FEE` — commodity CFDs and
 * exchange-traded share CFDs are where it shows up — read with both `DEAL_COMMISSION` and
 * `DEAL_FEE` printed next to the account statement's own figure for that trade. If `fee` is
 * negative when charged, delete the `Math.abs` and add it. Do not delete this comment on the
 * strength of one broker that reports zero for the field, which most do.
 * ========================================================================
 */
function executionFee(deal: ConnectorDeal): number {
  return numOr(deal.commission, 0) - Math.abs(numOr(deal.fee, 0));
}

/**
 * The instant a deal happened, at the best resolution the terminal offers.
 *
 * `timeMsc` first. Two deals closing one position in a single server tick share their second,
 * and the millisecond is the only thing that orders them — which matters here more than
 * anywhere else in this directory, because the pairing in `../trades.ts` walks deals in time
 * order and the entry deal has to come first.
 *
 * The epoch fallback survives from the MetaApi version and its justification is unchanged: an
 * `Execution` cannot be built without an `executedAt`, so a deal with no readable time is
 * recorded at the epoch where it is conspicuous, rather than dropped where it is not.
 */
const dealTime = (deal: ConnectorDeal): IsoInstant =>
  isoOr(deal.timeMsc ?? deal.time, "1970-01-01T00:00:00.000Z");

/* ------------------------------------------------------------------ */
/* Movements                                                           */
/* ------------------------------------------------------------------ */

/**
 * A deal's swap, as its own `funding` transaction.
 *
 * Folding swap into `Execution.fee` was the obvious alternative and it destroys information the
 * trader needs. Swap is financing on a held position, charged nightly and triple on Wednesdays;
 * commission is a transaction cost paid per fill. A carry trader's entire edge is the swap and a
 * scalper's entire cost is the commission, and one column holding both cannot answer either
 * question. FortaFlow already has the right home for it — `Transaction` of kind `funding`, which
 * is what the exchange adapters put a perpetual's funding payment in, and swap is the same
 * economic thing under a broker's name for it.
 *
 * The id is suffixed rather than reusing the deal's, because the deal ticket is already the
 * execution's `externalId` and the two rows live in different tables keyed the same way.
 * `:swap` is stable, which is what keeps the upsert idempotent across syncs.
 */
function swapTransactions(deal: ConnectorDeal, context: DealMapContext): Transaction[] {
  const swap = num(deal.swap);
  if (swap === null || swap === 0) return [];

  const providerSymbol = deal.symbol;
  const ref = symbolRef(providerSymbol);

  return [
    {
      kind: "funding",
      externalId: `${deal.ticket}:swap`,
      amount: swap,
      asset: context.accountCurrency,
      occurredAt: dealTime(deal),
      status: COMPLETED,
      description: providerSymbol ? `Swap on ${providerSymbol}` : "Swap",
      providerSymbol,
      symbol: ref.symbol,
      /**
       * MetaTrader charges swap as an amount and never publishes the rate it applied. The
       * symbol's configured `swapLong`/`swapShort` would be today's rates rather than the rate
       * used on a deal eighteen months ago, so reading them would attach a plausible and wrong
       * number to a historical row — and on this transport they are not even available to
       * misuse, since the connector sends no symbol specifications.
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
 * The mapping is stated per type rather than defaulted, and the default is `adjustment` carrying
 * MetaQuotes' own type string in the description — which is what `core/types.ts` prescribes for
 * anything that does not fit, and which means a nineteenth deal type MetaQuotes adds tomorrow
 * lands in the ledger with its name attached instead of vanishing.
 */
function toTransactions(deal: ConnectorDeal, context: DealMapContext): Transaction[] {
  const type = deal.type ?? "";
  const amount = numOr(deal.profit, 0);
  const base = {
    externalId: deal.ticket,
    amount,
    asset: context.accountCurrency,
    occurredAt: dealTime(deal),
    status: COMPLETED,
    description: describe(deal, type),
    raw: deal,
  };

  // A balance operation is a deposit or a withdrawal and MetaTrader does not say which — the
  // sign of `profit` is the only signal. Zero is neither, and is recorded as an adjustment
  // rather than as a deposit of nothing.
  if (type === "DEAL_TYPE_BALANCE") {
    if (amount > 0) return [{ ...base, kind: "deposit", network: null, txId: null }];
    if (amount < 0) {
      return [
        { ...base, kind: "withdrawal", network: null, txId: null, fee: null, feeCurrency: null },
      ];
    }
    return [{ ...base, kind: "adjustment" }];
  }

  // `DEAL_TAX` has no `TYPE_` infix and that is not a typo — see `DIVIDEND_TYPES` above and
  // `MT5_DEAL_TYPES` in `payloads.ts`. It is grouped with the sweeps because a tax withheld
  // by the broker is a charge that belongs to no market, which is what the branch says.
  if (COMMISSION_TYPES.has(type) || type === "DEAL_TYPE_CHARGE" || type === "DEAL_TAX") {
    // A charge that belongs to no market: the symbol is absent on all five commission sweep
    // types, so the market fields are null rather than "".
    return [{ ...base, kind: "fee", providerSymbol: null, symbol: null }];
  }

  if (type === "DEAL_TYPE_INTEREST") {
    return [{ ...base, kind: "interest", providerSymbol: null, symbol: null }];
  }

  /**
   * A dividend on a share CFD, as `funding`, alongside swap.
   *
   * This is a change from the MetaApi version, where both dividend types fell through to
   * `adjustment` with the other six. The reason for moving them is that a dividend adjustment
   * is the same shape of thing as a swap: a payment the trader receives or pays *for holding a
   * position on an instrument through a date*, per market, which is exactly what `funding`
   * means in this schema and exactly why swap is already there. Leaving them in `adjustment`
   * put share-CFD holding income in the same bucket as a dealing-desk correction, where no
   * consumer computing the cost or yield of carrying a position would find it.
   *
   * Conditional on the symbol being present, and that is not defensive noise. `funding`
   * declares `providerSymbol` and `symbol` as `string` rather than `string | null`, so a
   * dividend without a symbol could only be written as `""` — a market column that can never
   * be matched to an instrument, which is the same defect `mapBalances` refuses an empty
   * `asset` over. A dividend deal should always name its instrument; nobody here has seen one
   * to confirm it, so the branch is decided by the field rather than by the expectation, and
   * the fallback is where these rows used to live anyway.
   */
  if (DIVIDEND_TYPES.has(type) && deal.symbol) {
    const ref = symbolRef(deal.symbol);
    return [
      {
        ...base,
        kind: "funding",
        providerSymbol: deal.symbol,
        symbol: ref.symbol,
        /** A dividend is an amount per share, not a rate. There is nothing to put here. */
        fundingRate: null,
      },
    ];
  }

  // Credit, bonus, correction, the two cancelled-deal markers and a symbolless dividend are all
  // the broker moving the balance for a reason FortaFlow has no kind for, and each is
  // economically different from the others — credit is not the trader's money, a correction
  // usually is. `adjustment` with the provider's wording is the honest record; inventing a kind
  // per broker practice would be a taxonomy nobody could reconcile against.
  return [{ ...base, kind: "adjustment" }];
}

/**
 * A sentence for the trader, from the broker's own comment.
 *
 * ONE COMMENT FIELD NOW, AND IT IS THE BETTER ONE. MetaApi served two — `brokerComment` and its
 * own normalised `comment` — and this function preferred the former because it was what the
 * trader would see in their terminal. `DEAL_COMMENT` *is* that field, read from the terminal
 * itself, so the preference collapses into a single read rather than being lost.
 *
 * When it is empty the deal type is used, with its prefix stripped and underscores turned into
 * spaces, because "COMMISSION AGENT DAILY" is at least readable where `DEAL_TYPE_...` is not.
 * The pattern strips both spellings — `DEAL_TYPE_` and the bare `DEAL_` that the dividend and
 * tax members use — which is why it has an optional group in it.
 */
function describe(deal: ConnectorDeal, type: string): string {
  const comment = text(deal.comment);
  if (comment) return comment;
  if (!type) return "";
  const words = type
    .replace(/^DEAL_(TYPE_)?/, "")
    .replace(/_/g, " ")
    .trim();
  if (type === "DEAL_TYPE_BUY_CANCELED" || type === "DEAL_TYPE_SELL_CANCELED") {
    // The broker cancelled an already-executed deal and zeroed its result. No execution is
    // emitted for it — a phantom fill in the history would be worse than a movement of zero —
    // but the row is kept so the audit trail shows it happened.
    return `${words} (broker cancelled an executed deal)`;
  }
  return words;
}
