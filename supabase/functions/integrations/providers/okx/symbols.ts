/**
 * OKX instrument metadata → `Instrument`, and the symbol table every other mapper in
 * this provider consults.
 *
 * WHY A TABLE IS NEEDED EVEN THOUGH `instId` LOOKS SELF-DESCRIBING
 * `BTC-USDT` is hyphen-delimited, so unlike Binance's `BTCUSDT` it can be split
 * without a lookup — and that is exactly the trap. The split is easy; the *meaning*
 * of the parts is not, and the field that carries it is empty on the instrument types
 * that matter most. Confirmed against the live public instruments endpoint:
 *
 *   SPOT      `BTC-AUD`        baseCcy `BTC`, quoteCcy `AUD`,  settleCcy ""
 *   MARGIN    `BTC-USDT`       baseCcy `BTC`, quoteCcy `USDT`, settleCcy ""
 *   SWAP      `BTC-USD-SWAP`   baseCcy "",    quoteCcy "",     settleCcy `BTC`
 *   FUTURES   `BTC-USD-260828` baseCcy "",    quoteCcy "",     settleCcy `BTC`
 *
 * On SWAP and FUTURES both `baseCcy` and `quoteCcy` come back as empty strings. An
 * adapter that read `row.baseCcy` and trusted it would file every perpetual and every
 * dated future under a market with no base and no quote, and the trader's derivatives
 * history would group into one nameless bucket. The pair lives in `uly` and
 * `instFamily` instead (both `BTC-USD` on the rows above), which is where this file
 * reads it from.
 *
 * THE INVERSE/LINEAR DISTINCTION IS REAL MONEY, NOT A LABEL
 * `ctType` is `inverse` on `BTC-USD-SWAP` — one contract is worth `ctVal` 100 *USD*
 * (`ctValCcy: "USD"`) and settles in BTC — and `linear` on `BTC-USDT-SWAP`. The two
 * have identical-looking `instId`s to a careless reader and completely different P&L
 * behaviour, so `settle` is carried onto `SymbolParts` and into the normalised name
 * for inverse contracts, exactly as `providers/binance/symbols.ts` does for COIN-M.
 *
 * WHAT IS DELIBERATELY NOT HANDLED: OPTIONS. `instId` for an option is
 * `BTC-USD-260828-100000-C` and mapping the strike and the call/put leg into
 * `SymbolParts` — which has no field for either — would lose information rather than
 * normalise it. Options are declared absent on the descriptor instead. See `kindOf`.
 */

import type { Instrument, InstrumentKind, IsoInstant, SymbolParts } from "../../core/types.ts";

/** OKX's `instType` values, verbatim. `EVENTS` exists but is not supported here. */
export type OkxInstType = "SPOT" | "MARGIN" | "SWAP" | "FUTURES" | "OPTION";

/** The instrument types this adapter reads. Options and prediction markets excluded. */
export const SUPPORTED_INST_TYPES: readonly OkxInstType[] = ["SPOT", "MARGIN", "SWAP", "FUTURES"];

/**
 * One row from `/api/v5/public/instruments`, with the field names confirmed live.
 *
 * Every numeric quantity is a *string* in V5 — `ctVal: "100"`, `tickSz: "0.1"`,
 * `expTime: "1787904000000"`. That is not an inconsistency to normalise away at the
 * edge: it is the provider preserving decimal precision, and parsing `tickSz` to a
 * float only to count its decimal places is the one use that cannot lose anything.
 * Everything that is money keeps its string form and travels in `raw`.
 *
 * The index signature is what makes `raw` honest. OKX adds fields continuously — this
 * row carried `instIdCode`, `floatPxLmtPct` and `futureSettlement` when it was last
 * read, none of which existed in earlier versions — and a closed type would drop them
 * on the floor. `raw` is the evidence a trader disputing a number gets to see.
 */
export interface OkxInstrumentRow {
  instType?: string;
  instId?: string;
  /** `BTC-USD` on both `BTC-USD-SWAP` and `BTC-USD-260828`. Empty on SPOT. */
  instFamily?: string;
  /** The underlying pair. Same value as `instFamily` on everything seen so far. */
  uly?: string;
  /** Present on SPOT and MARGIN. **Empty string on SWAP and FUTURES.** */
  baseCcy?: string;
  quoteCcy?: string;
  /** What a derivative settles in. `BTC` on inverse, `USDT` on linear. Empty on SPOT. */
  settleCcy?: string;
  /** Contract value, as a decimal string. `"100"` on BTC-USD-SWAP. */
  ctVal?: string;
  /** The unit `ctVal` is denominated in. `"USD"` on an inverse contract. */
  ctValCcy?: string;
  ctMult?: string;
  /** `"linear"` or `"inverse"`. Empty on SPOT and MARGIN. */
  ctType?: string;
  /** Expiry, Unix ms as a string. Empty on SWAP and SPOT — not a sentinel date. */
  expTime?: string;
  lotSz?: string;
  minSz?: string;
  tickSz?: string;
  /** `"live"`, and the values below it that mean not-yet or no-longer tradable. */
  state?: string;
  listTime?: string;
  alias?: string;
  optType?: string;
  [key: string]: unknown;
}

/**
 * Decimal places from a tick or lot size string. `"0.001"` → 3, `"1"` → 0.
 *
 * Trailing zeros are stripped first, because `"0.00100000"` is three decimals and not
 * eight — padding, not precision. Printing a quantity to eight places on a market
 * that steps in thousandths reads as a rounding bug to the trader.
 */
const decimalsOf = (value: string | undefined): number | null => {
  if (!value) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const trimmed = value.includes(".") ? value.replace(/0+$/, "") : value;
  const dot = trimmed.indexOf(".");
  return dot < 0 ? 0 : trimmed.length - dot - 1;
};

/** A decimal string to a number, or null. Used only where the target field is numeric. */
const num = (value: string | undefined): number | null => {
  if (value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * OKX's millisecond-epoch-as-string → an ISO instant.
 *
 * An empty string is `undefined` and not the epoch. `expTime` is `""` on every
 * perpetual and every spot pair, and `new Date(Number(""))` is `1970-01-01` — which
 * would render "expired 56 years ago" on every perp card.
 */
const isoFrom = (epochMsString: string | undefined): IsoInstant | undefined => {
  if (!epochMsString) return undefined;
  const ms = Number(epochMsString);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
};

/**
 * `instType` → our kind.
 *
 * MARGIN maps to `spot` rather than to a kind of its own, because an OKX margin
 * market *is* the spot pair traded with borrowed funds — `BTC-USDT` appears under
 * both `instType`s with the same base, quote and tick size. The borrowing shows up as
 * `interest` transactions and as a `Position` with a `marginMode`, which is where it
 * belongs; calling the market itself something other than spot would split one
 * trader's BTC-USDT history into two unrelated markets.
 *
 * OPTION returns `option` for completeness, but no OKX option is ever fetched: the
 * descriptor does not declare the capability and `SUPPORTED_INST_TYPES` excludes it.
 * The branch exists so that a fill arriving from an options account is labelled
 * honestly rather than mislabelled as a future.
 */
export const kindOf = (instType: string | undefined, ctType?: string): InstrumentKind => {
  switch (instType) {
    case "SPOT":
    case "MARGIN":
      return "spot";
    case "SWAP":
      return "perp";
    case "FUTURES":
      return "future";
    case "OPTION":
      return "option";
    default:
      // An instType we have not seen. `ctType` is the only other signal, and its
      // presence at all means a contract rather than a spot pair.
      return ctType === "linear" || ctType === "inverse" ? "perp" : "spot";
  }
};

/**
 * `BASE/QUOTE` plus a suffix saying what kind of contract it is.
 *
 * Identical in shape to `providers/binance/symbols.ts`'s `normalisedName`, and that is
 * the entire point: `BTC/USDT:PERP` has to be the same string whether the fill came
 * from Binance's `BTCUSDT` on fapi or OKX's `BTC-USDT-SWAP`, or the two will sit in
 * the UI as unrelated markets and a trader running the same strategy on both venues
 * cannot see it as one strategy.
 *
 * The settle asset is appended for inverse contracts only, for the same reason it is
 * there: `BTC/USD-BTC:PERP` settles in coin and `BTC/USDT:PERP` in stablecoin, and
 * collapsing them loses the distinction that drives their P&L.
 */
export function normalisedName(parts: Omit<SymbolParts, "normalised">): string {
  const pair = `${parts.base}/${parts.quote}`;
  const inverse = parts.settle && parts.settle !== parts.quote;
  const settle = inverse ? `-${parts.settle}` : "";
  switch (parts.kind) {
    case "perp":
      return `${pair}${settle}:PERP`;
    case "future":
      return parts.expiry
        ? `${pair}${settle}:FUT@${parts.expiry.slice(0, 10)}`
        : `${pair}${settle}:FUT`;
    case "option":
      return `${pair}${settle}:OPT`;
    default:
      return pair;
  }
}

/**
 * Base and quote for a row, reading the field that is actually populated.
 *
 * This is the function the file exists for. On SPOT and MARGIN the answer is
 * `baseCcy`/`quoteCcy` straight from the row. On SWAP and FUTURES those are empty
 * strings and the pair has to be split out of `instFamily` (or `uly`, which has
 * carried the same value on every row observed) — `BTC-USD` → `BTC` + `USD`.
 *
 * Falling back to splitting `instId` is the last resort and it is bounded: the first
 * two hyphen-separated segments are the pair on every instId format OKX publishes,
 * because the suffix that follows is either `SWAP`, a `YYMMDD` expiry, or an option's
 * strike and leg. That makes the fallback safe in a way Binance's suffix-guessing
 * never is, which is why there is no equivalent of `FALLBACK_QUOTES` here.
 */
function pairOf(row: OkxInstrumentRow): { base: string; quote: string } {
  const base = row.baseCcy ?? "";
  const quote = row.quoteCcy ?? "";
  if (base !== "" && quote !== "") return { base, quote };

  const family = row.instFamily || row.uly || row.instId || "";
  const [famBase = "", famQuote = ""] = family.split("-");
  return { base: famBase, quote: famQuote };
}

/** One instruments row → `Instrument`, with the provider's row kept verbatim. */
export function toInstrument(row: OkxInstrumentRow): Instrument {
  const kind = kindOf(row.instType, row.ctType);
  const { base, quote } = pairOf(row);
  const settle = row.settleCcy || undefined;
  const expiry = isoFrom(row.expTime);

  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote,
    kind,
    ...(settle ? { settle } : {}),
    ...(expiry ? { expiry } : {}),
  };

  return {
    ...parts,
    normalised: base && quote ? normalisedName(parts) : (row.instId ?? ""),
    providerSymbol: row.instId ?? "",
    // `ctVal` is what one contract is worth, in `ctValCcy`. Null on spot and margin,
    // where the row leaves it empty and a contract size would be meaningless.
    contractSize: num(row.ctVal),
    pricePrecision: decimalsOf(row.tickSz),
    // `lotSz` is the step, `minSz` the floor. The step is what decides how many
    // decimals a quantity may legitimately have; the minimum is a separate fact.
    quantityPrecision: decimalsOf(row.lotSz),
    minQuantity: num(row.minSz),
    // Confirmed live values are `live`, `preopen` and `rebase`; the docs add `suspend`
    // and `expired`. Only `live` is tradable now, and anything else is reported as
    // inactive rather than guessed at — a `preopen` market the trader cannot yet
    // trade should not appear as available.
    active: row.state === "live",
    raw: row,
  };
}

/**
 * A lookup over the instruments fetched for a connection.
 *
 * KEYED ON `instId` ALONE, UNLIKE THE BINANCE TABLE
 * `providers/binance/symbols.ts` keys on `(segment, symbol)` because `BTCUSDT` names
 * a spot pair on one host and a perpetual on another, and one would silently
 * overwrite the other. OKX has no such collision by construction: a perpetual is
 * `BTC-USDT-SWAP` and the spot pair is `BTC-USDT`, so `instId` is globally unique
 * across instrument types and a flat map is correct rather than merely convenient.
 *
 * The one genuine overlap is SPOT and MARGIN, which share `BTC-USDT` exactly. They
 * are the same market — same base, quote, tick and lot — so whichever is inserted
 * second overwrites an identical value. That is safe, and it is the reason `kindOf`
 * maps MARGIN to `spot`: if the two produced different kinds, this map would flip
 * between them depending on fetch order.
 */
export class OkxSymbolTable {
  private readonly byInstId = new Map<string, Instrument>();

  add(rows: readonly OkxInstrumentRow[]): this {
    for (const row of rows) {
      if (!row?.instId) continue;
      this.byInstId.set(row.instId, toInstrument(row));
    }
    return this;
  }

  get(instId: string): Instrument | undefined {
    return this.byInstId.get(instId);
  }

  instruments(): Instrument[] {
    return [...this.byInstId.values()];
  }

  get size(): number {
    return this.byInstId.size;
  }

  /**
   * Split an `instId`, from metadata when we hold it and from its shape when we do not.
   *
   * The fallback is not a nicety. `/api/v5/trade/fills-history` reports `instId` and
   * `instType` and nothing else about the market, and a fill from two months ago can
   * name an instrument OKX has since delisted or expired — every dated future does
   * this by design, since `BTC-USD-260828` stops being listed the day it settles.
   * Without a shape parse, every expired-future fill in a trader's history would have
   * no base, no quote and no kind.
   */
  parse(instId: string, instType?: string): SymbolParts {
    const known = this.get(instId);
    if (known) {
      const { base, quote, kind, settle, expiry, normalised } = known;
      return {
        base,
        quote,
        kind,
        ...(settle ? { settle } : {}),
        ...(expiry ? { expiry } : {}),
        normalised,
      };
    }
    return parseInstId(instId, instType);
  }

  /** `SymbolRef` for any row that names a market, resolved or not. */
  ref(
    instId: string,
    instType?: string,
  ): {
    providerSymbol: string;
    symbol: string;
    instrumentKind: InstrumentKind;
  } {
    const parts = this.parse(instId, instType);
    return { providerSymbol: instId, symbol: parts.normalised, instrumentKind: parts.kind };
  }
}

/** `260828` → `2026-08-28T00:00:00.000Z`. OKX dates its contracts YYMMDD, like Binance. */
const expiryFromSuffix = (suffix: string): IsoInstant | undefined => {
  if (!/^\d{6}$/.test(suffix)) return undefined;
  const year = 2000 + Number(suffix.slice(0, 2));
  const month = Number(suffix.slice(2, 4));
  const day = Number(suffix.slice(4, 6));
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return new Date(Date.UTC(year, month - 1, day)).toISOString();
};

/**
 * The shape parse, exported so it can be tested on the formats that break it.
 *
 * OKX's `instId` grammar, confirmed against live rows of every instrument type:
 *
 *   `BTC-USDT`                 SPOT or MARGIN
 *   `BTC-USD-SWAP`             SWAP; the pair is segments 1-2, the literal `SWAP` marks it
 *   `BTC-USD-260828`           FUTURES; segment 3 is a YYMMDD expiry
 *   `BTC-USD-260828-100000-C`  OPTION; strike then `C`/`P`
 *
 * Because the delimiter is explicit, this is a parse and not a guess — which is worth
 * stating because the equivalent Binance function *is* a guess, working through a list
 * of candidate quote assets longest-first. The failure modes that list exists for
 * (`USDTUSD`, `1000PEPEUSDT`) simply cannot arise here.
 *
 * Settlement is the one thing the shape cannot tell us. `BTC-USD-SWAP` is inverse and
 * settles in BTC while `BTC-USDT-SWAP` is linear and settles in USDT, and the only
 * signal in the string is that a `USD` quote on OKX means inverse in practice. That
 * inference is made explicitly and narrowly below, and it is confined to the fallback
 * path: any instrument still listed comes through the table with `settleCcy` read from
 * the provider.
 */
export function parseInstId(instId: string, instType?: string): SymbolParts {
  const segments = instId.split("-");
  const base = segments[0] ?? instId;
  const quote = segments[1] ?? "";
  const third = segments[2];

  const kind: InstrumentKind =
    segments.length >= 5
      ? "option"
      : third === "SWAP"
        ? "perp"
        : third !== undefined && /^\d{6}$/.test(third)
          ? "future"
          : kindOf(instType);

  const expiry = third !== undefined ? expiryFromSuffix(third) : undefined;
  // Inverse contracts on OKX are quoted in USD and settled in the base asset; linear
  // ones are quoted and settled in the stablecoin. Applied only to derivatives, and
  // only when the table could not answer.
  const derivative = kind === "perp" || kind === "future" || kind === "option";
  const settle = derivative ? (quote === "USD" ? base : quote) : undefined;

  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote,
    kind,
    ...(settle ? { settle } : {}),
    ...(expiry ? { expiry } : {}),
  };
  return {
    ...parts,
    // With no quote there is nothing to normalise into, so the provider's own spelling
    // stands. That is deliberately visible rather than quietly wrong: a card reading
    // `BTC-USDT-SWAP` says we could not classify it, where `BTC-U/SDT` would say
    // something false.
    normalised: base && quote ? normalisedName(parts) : instId,
  };
}
