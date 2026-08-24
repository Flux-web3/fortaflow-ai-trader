/**
 * Kraken `TradesHistory` → `Execution`.
 *
 * A fill is the record a trader's whole P&L is computed from, so every field below was
 * checked against Kraken's OpenAPI `trade-2` schema and its worked example rather than
 * inferred from a client library.
 *
 *     THVRQM-33VKH-UCI7BS:
 *       ordertxid: OQCLML-BW3P3-BUCMWZ    postxid: TKH2SE-M7IF5-CFI7LT
 *       pair: XXBTZUSD                    time: 1688667796.8802
 *       type: buy                         ordertype: limit
 *       price: '30010.00000'              cost: '600.20000'
 *       fee: '0.00000'                    vol: '0.02000000'
 *       margin: '0.00000'                 misc: ''
 *       trade_id: 40274859                maker: true
 *
 * THE ID IS THE MAP KEY, NOT `trade_id`. `CONFLICT_KEYS.executions` is
 * `(user_id, account_id, external_id)`, and that key is the only thing standing between
 * a re-read window and a doubled trade history. `trade_id` is a per-account integer
 * sequence — `40274859`, `39482674` — and integers from different sequences collide;
 * the map key `THVRQM-33VKH-UCI7BS` is Kraken's global transaction id and is what every
 * other Kraken endpoint refers to a fill by. `trade_id` is preserved in `raw` because it
 * is what a trader sees in a CSV export from Kraken's own UI.
 *
 * FEE CURRENCY IS THE QUOTE ASSET, NOT A FIELD. Kraken sends no fee currency: the schema
 * documents `fee` as "Total fee (quote currency)", and the `fcib`/`fciq` order flags
 * that choose base or quote are recorded on the *order*, not on the fill. So the quote
 * asset of the pair is used, and where the pair is unknown the fee is still recorded
 * with an empty currency rather than being dropped — a fee with an unlabelled currency
 * is recoverable from `raw`; a discarded fee is not.
 *
 * `maker` IS A BOOLEAN AND MAY BE ABSENT. `maker: true` → maker, `false` → taker, absent
 * → `unknown`. Collapsing absent into taker would misreport the fee tier on any older
 * fill predating the field, and `Liquidity` has an `unknown` member for exactly this.
 */

import type { Execution, Liquidity, Side } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import { decimal, flags, isoFromSeconds, num, numOr0 } from "../scalars.ts";
import type { KrakenSymbolTable } from "../symbols.ts";

/** A `trade-2` row. The optional `c*` fields appear only when the fill opened a position. */
export interface KrakenTrade {
  ordertxid?: string;
  postxid?: string;
  pair?: string;
  time?: number;
  type?: string;
  ordertype?: string;
  price?: string;
  cost?: string;
  fee?: string;
  vol?: string;
  margin?: string;
  leverage?: string;
  misc?: string;
  trade_id?: number;
  maker?: boolean;
  /** `open` | `closed`, present only when the fill opened a position. */
  posstatus?: string;
  /** Net P&L of the closed portion. A number, not a string — see below. */
  net?: number;
  ledgers?: string[];
  [key: string]: unknown;
}

/**
 * `buy` | `sell` → `Side`, and anything else is a refusal rather than a guess.
 *
 * `Side` has no `unknown` member, so an unrecognised value has to become either a
 * fabricated direction or an error. A fill filed on the wrong side inverts a position
 * and every figure derived from it, and it does so silently — so the row is rejected and
 * `raw` keeps the evidence. `dataIntegrity` is non-retryable, which is correct: the same
 * bytes will parse the same way on a second attempt.
 */
function sideOf(value: unknown, id: string): Side {
  if (value === "buy") return "buy";
  if (value === "sell") return "sell";
  throw dataIntegrityError(
    `Kraken fill ${id} has type "${String(value)}", which is neither buy nor sell, so it ` +
      `was not saved rather than being saved on a guessed side.`,
    { providerId: "kraken", capability: "executions" },
  );
}

const liquidityOf = (maker: unknown): Liquidity =>
  maker === true ? "maker" : maker === false ? "taker" : "unknown";

/**
 * One fill → one `Execution`.
 *
 * `txid` is the map key from the response object, passed in because the entry itself does
 * not contain it.
 *
 * `realisedPnl` comes from `net`, which is present only when the fill closed part of a
 * margin position. Kraken types it as a *number* while every money field beside it is a
 * string — an inconsistency in their schema, not a transcription error here — so `num()`
 * accepts both. On a spot fill it is absent and `null` is the honest answer: a spot buy
 * realises nothing, and writing `0` would make a portfolio's realised-P&L total
 * indistinguishable from a real break-even close.
 *
 * `executedAt` has no fallback. A fill with no usable timestamp cannot be placed in a
 * window, cannot be resumed from a cursor and would silently anchor to the epoch,
 * dragging every "since" query back to 1970. Kraken always sends `time`; if it ever does
 * not, that is a schema change worth failing on.
 */
export function toExecution(
  txid: string,
  trade: KrakenTrade,
  symbols: KrakenSymbolTable,
): Execution {
  const pair = trade.pair ?? "";
  const parts = symbols.parse(pair);
  const executedAt = isoFromSeconds(trade.time);
  if (executedAt === null) {
    throw dataIntegrityError(
      `Kraken fill ${txid} has no usable time (${String(trade.time)}), so it was not ` +
        `saved rather than being dated to the epoch.`,
      { providerId: "kraken", capability: "executions" },
    );
  }
  return {
    providerSymbol: pair,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
    externalId: txid,
    orderExternalId: trade.ordertxid ?? null,
    positionExternalId: trade.postxid ?? null,
    side: sideOf(trade.type, txid),
    quantity: numOr0(trade.vol),
    price: numOr0(trade.price),
    quoteQuantity: num(trade.cost),
    fee: numOr0(trade.fee),
    feeCurrency: parts.quote,
    liquidity: liquidityOf(trade.maker),
    realisedPnl: num(trade.net),
    executedAt,
    raw: { txid, ...trade },
  };
}

/**
 * The whole `trades` map → `Execution[]`, oldest first.
 *
 * Sorted ascending because the sync engine's cursor advances forwards and a page written
 * newest-first would record the *oldest* row of the page as the high-water mark, causing
 * every subsequent incremental run to re-read from behind it.
 *
 * `closing` in `misc` is not filtered out. Kraken flags a fill that closes part of a
 * margin position with it, and such a fill is still a fill: it moved quantity and it paid
 * a fee. `consolidate_taker` on the request already controls whether a taker's fills
 * arrive aggregated, and that is the only aggregation this adapter accepts — one applied
 * by Kraken, visible in `raw`, rather than one invented here.
 */
export function toExecutions(
  trades: Record<string, KrakenTrade>,
  symbols: KrakenSymbolTable,
): Execution[] {
  return Object.entries(trades)
    .filter(([, trade]) => trade && typeof trade === "object")
    .map(([txid, trade]) => toExecution(txid, trade, symbols))
    .sort((left, right) => left.executedAt.localeCompare(right.executedAt));
}

/** `misc` as a flag set, for a caller that wants to know whether a fill was closing. */
export const tradeFlags = (trade: KrakenTrade): Set<string> => flags(trade.misc);

/** Kraken's verbatim decimal for a field, for a reconciliation that must not round. */
export const tradeDecimal = (trade: KrakenTrade, field: "vol" | "price" | "cost" | "fee") =>
  decimal(trade[field]);


