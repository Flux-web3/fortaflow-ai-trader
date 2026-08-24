/**
 * `GET /api/v5/account/bills-archive` → the `Transaction` rows that are not fills.
 *
 * WHAT THIS ENDPOINT IS. The trading account's ledger: one row per movement of value, with
 * `balChg` as the signed change to the balance. It is the only place funding payments and
 * margin interest are readable on OKX, which is the reason this file exists.
 *
 * THE TRAP: HALF OF THIS LEDGER IS ALREADY REPORTED AS EXECUTIONS.
 * Bill `type` `2` is a trade, and every one of those rows corresponds to a fill that
 * `fetchExecutions` reads from `/trade/fills-history` — same `tradeId`, same fee, same
 * instant. Mapping them here as well would count every trade twice: once as an execution
 * and once as a ledger movement, with the fee appearing in both. The trader's realised P&L
 * would be roughly double and there would be nothing in the logs to explain it.
 *
 * Liquidations (`5`) and auto-deleveraging (`9`) are the same story — they are closes
 * executed on the book, and they appear in `fills-history` as fills. All three types are
 * therefore skipped here deliberately, and `SKIPPED_TYPES` is the whole of that decision.
 *
 * WHAT IS NOT SKIPPED IS NEVER DROPPED. `core/types.ts` is explicit: anything a provider
 * reports that does not fit a kind becomes an `adjustment` carrying the provider's own
 * wording, because a movement missing from the ledger is a balance that will not reconcile
 * and no way to find out why. OKX publishes more bill types than are mapped below and adds
 * to the list; every unmapped one lands as an `adjustment` with its type number in the
 * description rather than being silently discarded.
 */

import type { Transaction } from "../../../core/types.ts";
import type { OkxSymbolTable } from "../symbols.ts";
import { isoFromMsOr, num, numOr, text } from "./scalars.ts";

/** One bill row. Strings throughout, and `""` for anything the type does not use. */
export interface OkxBillRow {
  /** Unique per movement, and what the endpoint's pagination walks. */
  billId?: string;
  /** The bill type — see `BILL_TYPES`. `"8"` is a funding fee. */
  type?: string;
  /** The finer-grained subtype. `"173"`/`"174"` are funding paid and received. */
  subType?: string;
  /** Creation time, Unix ms as a string. */
  ts?: string;
  /** The signed change to the balance. Negative when value left the trader. */
  balChg?: string;
  bal?: string;
  posBalChg?: string;
  posBal?: string;
  sz?: string;
  ccy?: string;
  pnl?: string;
  /** Signed the same way as on a fill: negative is a charge. */
  fee?: string;
  interest?: string;
  mgnMode?: string;
  instType?: string;
  instId?: string;
  ordId?: string;
  execType?: string;
  /** The account a transfer came from, in OKX's own terms. */
  from?: string;
  /** The account a transfer went to. */
  to?: string;
  /** OKX's own wording, when it supplies any. */
  notes?: string;
  tradeId?: string;
  clOrdId?: string;
  [key: string]: unknown;
}

/**
 * Bill types that are trade-derived and therefore already reported as executions.
 *
 * `2` trade, `5` liquidation, `9` auto-deleveraging. See the note at the top of the file:
 * this set is what stops the ledger double-counting the fills.
 */
const SKIPPED_TYPES: ReadonlySet<string> = new Set(["2", "5", "9"]);

/** The types mapped to a specific kind. Everything else becomes an `adjustment`. */
const TRANSFER_TYPES: ReadonlySet<string> = new Set(["1", "6", "12"]);
const INTEREST_TYPES: ReadonlySet<string> = new Set(["7"]);
const FUNDING_TYPES: ReadonlySet<string> = new Set(["8"]);
/** `3` is delivery — the settlement of an expiring contract, which is not a fill. */
const DELIVERY_TYPES: ReadonlySet<string> = new Set(["3"]);

/** Funding paid and funding received, for the accounts whose bills only carry a subtype. */
const FUNDING_SUBTYPES: ReadonlySet<string> = new Set(["173", "174"]);
/** Interest deduction for market loans (`9`) and for VIP loans (`14`). */
const INTEREST_SUBTYPES: ReadonlySet<string> = new Set(["9", "14"]);

/**
 * The bill types this file can name, for the description on an unmapped row.
 *
 * Only the values confirmed from OKX's published bill-type table are listed. An unlisted
 * type is described by its number, which is more useful to whoever has to look it up than
 * an invented label would be.
 */
const BILL_TYPES: Record<string, string> = {
  "1": "Transfer",
  "2": "Trade",
  "3": "Delivery",
  "4": "Auto token conversion",
  "5": "Liquidation",
  "6": "Margin transfer",
  "7": "Interest deduction",
  "8": "Funding fee",
  "9": "Auto-deleveraging",
  "10": "Clawback",
  "11": "System token conversion",
  "12": "Strategy transfer",
  "13": "Delta dynamic hedging",
  "14": "Block trade",
  "22": "Repay",
};

/** OKX's own wording where it gives any, otherwise the bill type spelled out. */
function describe(row: OkxBillRow): string {
  const notes = text(row.notes);
  if (notes) return notes;
  const type = text(row.type);
  const label = BILL_TYPES[type];
  if (label) return label;
  return type ? `OKX bill type ${type}` : "";
}

/**
 * The signed amount.
 *
 * `balChg` is the authority: it is what actually moved, already signed, and it nets the fee
 * on the movements that carry one. `fee` and `pnl` are the fallbacks for the bill types
 * that report a component without a balance change — both are signed the same way, so no
 * negation happens anywhere in this file.
 */
const amountOf = (row: OkxBillRow): number =>
  num(row.balChg) ?? num(row.pnl) ?? numOr(row.fee, 0);

/**
 * One bill as a `Transaction`, or `undefined` when it duplicates an execution.
 *
 * `status` is always `completed`: a bill exists because the movement settled. OKX has no
 * pending state in this ledger — a deposit still confirming has no bill yet, which is why
 * `map/transfers.ts` handles those separately and does report a status.
 */
export function toTransaction(
  row: OkxBillRow,
  symbols: OkxSymbolTable,
  fallbackTime: string,
): Transaction | undefined {
  const externalId = text(row.billId);
  if (!externalId) return undefined;

  const type = text(row.type);
  const subType = text(row.subType);
  if (SKIPPED_TYPES.has(type)) return undefined;

  const base = {
    externalId,
    amount: amountOf(row),
    asset: text(row.ccy).toUpperCase(),
    occurredAt: isoFromMsOr(row.ts, fallbackTime),
    status: "completed" as const,
    description: describe(row),
    raw: row,
  };

  const instId = text(row.instId);

  if (FUNDING_TYPES.has(type) || FUNDING_SUBTYPES.has(subType)) {
    const ref = symbols.ref(instId, row.instType);
    return {
      ...base,
      kind: "funding",
      providerSymbol: ref.providerSymbol,
      symbol: ref.symbol,
      // OKX reports the payment and not the rate on this endpoint. Deriving it would need
      // the position's notional at the funding instant, which the ledger does not carry.
      fundingRate: null,
    };
  }

  if (INTEREST_TYPES.has(type) || INTEREST_SUBTYPES.has(subType)) {
    return {
      ...base,
      kind: "interest",
      // Margin interest is charged per borrowed asset rather than per market, so `instId`
      // is usually blank here — and null is the honest value for it when it is.
      providerSymbol: instId || null,
      symbol: instId ? symbols.ref(instId, row.instType).symbol : null,
    };
  }

  if (TRANSFER_TYPES.has(type)) {
    return {
      ...base,
      kind: "transfer",
      fromAccount: text(row.from) || null,
      toAccount: text(row.to) || null,
    };
  }

  if (DELIVERY_TYPES.has(type) && instId) {
    const ref = symbols.ref(instId, row.instType);
    return {
      ...base,
      kind: "realisedPnl",
      providerSymbol: ref.providerSymbol,
      symbol: ref.symbol,
      // The bill names the instrument, never the position it settled.
      positionExternalId: null,
    };
  }

  // Everything else, kept rather than dropped. See the note at the top of the file.
  return { ...base, kind: "adjustment" };
}

/** Every bill that is not already an execution. */
export function toTransactions(
  rows: OkxBillRow[] | undefined,
  symbols: OkxSymbolTable,
  fallbackTime: string,
): Transaction[] {
  const transactions: Transaction[] = [];
  for (const row of rows ?? []) {
    const transaction = toTransaction(row, symbols, fallbackTime);
    if (transaction) transactions.push(transaction);
  }
  return transactions;
}
