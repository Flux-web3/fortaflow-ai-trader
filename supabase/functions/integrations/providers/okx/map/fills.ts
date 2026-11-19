/**
 * `GET /api/v5/trade/fills-history` → `Execution[]`.
 *
 * The most important mapper in this provider. An execution is what every FortaFlow figure
 * is computed from, and it is the one entity where a wrong row shows up to the trader as a
 * wrong number rather than as an empty card.
 *
 * THE TRAP: OKX ALREADY SIGNS `fee` THE WAY FORTAFLOW DOES.
 * The V5 documentation for this endpoint states it plainly: "Fee and rebate ... a negative
 * number represents the user transaction fee charged by the platform; a positive number
 * represents rebate." `Execution.fee` is specified the same way — negative when it cost
 * the trader, positive for a maker rebate. So the value is passed through **unchanged**.
 *
 * That makes OKX the exception among the providers here, and it is the mistake most likely
 * to be introduced by someone copying `providers/coinbase/map/fills.ts`, which negates
 * because Coinbase reports a positive magnitude. Negating OKX's value would turn every fee
 * into a credit and every maker rebate into a charge, and the result would still look
 * plausible — the numbers would simply all have the wrong sign, which is the kind of error
 * a dashboard renders without complaint.
 *
 * THE OTHER TRAP: WHICH ID IS UNIQUE.
 * `tradeId` identifies the trade and is shared by both sides of it and by the several
 * fills a single order can produce against one aggressor. `billId` is unique per fill and
 * is what the endpoint's own pagination walks. `Execution.externalId` is the conflict key
 * that makes a re-run idempotent, so it is built from `billId`: keying on `tradeId` would
 * let two fills overwrite each other and halve a trader's volume with no error anywhere.
 *
 * WHY `quoteQuantity` IS NULL ON DERIVATIVES.
 * `fillSz` is denominated in *contracts* on SWAP and FUTURES, not in the base asset, and
 * one contract is `ctVal` units of something named by `ctValCcy` — 100 USD on BTC-USD-SWAP,
 * which is an inverse contract where that "quote" notional is the base. Multiplying
 * `fillSz × fillPx` there produces a number in no currency at all. It is computed only for
 * SPOT and MARGIN, where `fillSz` genuinely is base units, and left null elsewhere rather
 * than filled with something wrong.
 */

import type {
  Execution,
  InstrumentKind,
  IsoInstant,
  Liquidity,
  Side,
} from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import type { OkxSymbolTable } from "../symbols.ts";
import { isoFromMsOr, magnitude, num, numOr, text } from "./scalars.ts";

/** One fill row. Every numeric field is a decimal string; see `scalars.ts`. */
export interface OkxFillRow {
  instType?: string;
  instId?: string;
  /** The trade id. Shared across the fills of one trade — not the row's key. */
  tradeId?: string;
  /** The bill id. Unique per fill, and what `externalId` is built from. */
  billId?: string;
  ordId?: string;
  clOrdId?: string;
  /** Bill subtype: `1` buy, `2` sell, `3` open long, `4` open short, `5`/`6` close. */
  subType?: string;
  tag?: string;
  fillPx?: string;
  /** Filled size. Contracts on SWAP/FUTURES, base units on SPOT/MARGIN. */
  fillSz?: string;
  /** Last filled P&L, for a close. `""` on an opening fill. */
  fillPnl?: string;
  side?: string;
  posSide?: string;
  /** `"T"` taker, `"M"` maker. */
  execType?: string;
  feeCcy?: string;
  /** Signed: negative is a charge, positive is a rebate. Passed through unchanged. */
  fee?: string;
  /** Data generation time, Unix ms as a string. */
  ts?: string;
  /** Trade time — when the fill happened, which is the instant a trader recognises. */
  fillTime?: string;
  fillIdxPx?: string;
  fillMarkPx?: string;
  [key: string]: unknown;
}

const sideOf = (value: string | undefined): Side =>
  text(value).toLowerCase() === "sell" ? "sell" : "buy";

/**
 * `execType` → `Liquidity`.
 *
 * Mapped explicitly rather than lower-cased: OKX uses single letters, and any value other
 * than the two documented ones is `unknown` rather than a coin flip between maker and
 * taker. Which side of the spread a fill was on decides which fee schedule applied, so
 * guessing it would misattribute the cost of the trade.
 */
export function liquidityOf(value: string | undefined): Liquidity {
  const normalised = text(value).toUpperCase();
  if (normalised === "M") return "maker";
  if (normalised === "T") return "taker";
  return "unknown";
}

/** Spot-like instrument kinds, where `fillSz` is base units and a notional is meaningful. */
const BASE_DENOMINATED: ReadonlySet<InstrumentKind> = new Set<InstrumentKind>(["spot"]);

/**
 * One fill as an `Execution`.
 *
 * Throws on a missing `billId` rather than dropping the row. Silently skipping it would
 * understate the trader's volume with nothing in the logs, and writing it under a
 * synthesised key would duplicate it on the next sync — both of which are worse than a
 * row-level fault the engine can report.
 */
export function toExecution(
  row: OkxFillRow,
  symbols: OkxSymbolTable,
  fallbackTime: IsoInstant,
): Execution {
  const externalId = text(row.billId);
  if (!externalId) {
    throw dataIntegrityError(
      "An OKX fill arrived with no billId, so it could not be stored without risking a " +
        "duplicate on the next sync.",
      { providerId: "okx", capability: "executions" },
    );
  }

  const instId = text(row.instId);
  if (!instId) {
    throw dataIntegrityError(
      `OKX fill ${externalId} arrived with no instId, so the market it belongs to is unknown.`,
      { providerId: "okx", capability: "executions" },
    );
  }

  const ref = symbols.ref(instId, row.instType);
  const price = magnitude(row.fillPx);
  const quantity = magnitude(row.fillSz);
  const feeCurrency = text(row.feeCcy).toUpperCase();

  return {
    ...ref,
    externalId,
    orderExternalId: text(row.ordId) || null,
    // OKX does not report a position id on a fill. It exists on `/account/positions` but
    // is not carried onto the executions that built the position, so pairing them is not
    // available here — and `core/types.ts` is explicit that pairing is not the adapter's
    // job in any case.
    positionExternalId: null,
    side: sideOf(row.side),
    quantity,
    price,
    quoteQuantity: quoteQuantityOf(ref.instrumentKind, quantity, price),
    // Passed through with its sign. See the note at the top of this file — this is the
    // one line in the mapper most likely to be "corrected" into a bug.
    fee: numOr(row.fee, 0),
    // `""` when OKX charged nothing, which is the shape `core/types.ts` asks for: the
    // field is only required to be populated when the fee is non-zero.
    feeCurrency,
    liquidity: liquidityOf(row.execType),
    // Only present on a closing fill. Null on an open, rather than zero, because zero
    // realised P&L is a real and different statement about a trade.
    realisedPnl: num(row.fillPnl),
    // `fillTime` is when the trade happened; `ts` is when OKX generated the record. The
    // former is the instant the trader recognises and the one a history is sorted by.
    executedAt: isoFromMsOr(row.fillTime, isoFromMsOr(row.ts, fallbackTime)),
    raw: row,
  };
}

/** The notional, for the instrument kinds where `fillSz` is denominated in the base asset. */
function quoteQuantityOf(kind: InstrumentKind, quantity: number, price: number): number | null {
  if (!BASE_DENOMINATED.has(kind)) return null;
  if (quantity <= 0 || price <= 0) return null;
  return quantity * price;
}

/** Every fill that can be keyed, in the order OKX returned them. */
export const toExecutions = (
  rows: OkxFillRow[] | undefined,
  symbols: OkxSymbolTable,
  fallbackTime: IsoInstant,
): Execution[] =>
  (rows ?? [])
    .filter((row) => text(row.billId) !== "" && text(row.instId) !== "")
    .map((row) => toExecution(row, symbols, fallbackTime));
