/**
 * Taking a MetaTrader symbol apart.
 *
 * This is the hardest pure problem in the adapter and the one most likely to be got
 * wrong quietly. A MetaTrader symbol is whatever the broker typed into their server
 * config: `EURUSD` at one broker, `EURUSD.pro` at the next, `EURUSDm` on a cent
 * account, `EURUSD_raw`, `EURUSD-5`, `#EURUSD`. All five are the same market and a
 * trader with two accounts at two brokers expects one row in a grouped view, so the
 * broker's decoration has to come off before anything is compared.
 *
 * What must NOT happen is the tempting shortcut of slicing the last three characters
 * off as the quote asset. It gets `EURUSD` right and `XAUUSD` right and then reports
 * `US30` as `US/30`, `BTCUSDT` as `BTCUS/DT` and `GER40.cash` as `GER40.c/ash`. So
 * classification is driven by MetaApi's own `MetatraderSymbolSpecification`
 * wherever one is available — `baseCurrency`, `profitCurrency` and
 * `priceCalculationMode` are the broker's own answer and need no guessing — and the
 * heuristic below is the fallback for the case that cannot avoid it: a deal or an
 * order carries only a symbol string, and fetching a specification per historical
 * symbol would cost 50 rate-limit credits each on a backfill that may name hundreds.
 *
 * The two paths are deliberately separate functions so a test can prove they agree.
 */

import type { InstrumentKind, SymbolParts } from "../../core/types.ts";
import type { MetaApiSymbolCalcMode, MetaApiSymbolSpecification } from "./payloads.ts";

/* ------------------------------------------------------------------ */
/* Asset vocabularies                                                  */
/* ------------------------------------------------------------------ */

/** Precious metals, which MetaTrader quotes as forex pairs but which are not forex. */
const METALS = new Set(["XAU", "XAG", "XPT", "XPD"]);

/**
 * The fiat currencies a retail MetaTrader broker actually lists.
 *
 * A closed list rather than "any three uppercase letters" because that predicate
 * matches `USO`, `BTC` and `SPX`. Being wrong in the permissive direction turns a
 * CFD on oil into a currency pair; being wrong in the restrictive direction leaves a
 * genuine exotic classified as a CFD, which is a cosmetic loss with `raw` intact.
 */
const FIAT = new Set([
  "USD",
  "EUR",
  "GBP",
  "JPY",
  "CHF",
  "AUD",
  "NZD",
  "CAD",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "CZK",
  "HUF",
  "RON",
  "TRY",
  "ZAR",
  "MXN",
  "SGD",
  "HKD",
  "CNH",
  "CNY",
  "INR",
  "THB",
  "RUB",
  "ILS",
  "KRW",
  "TWD",
  "BRL",
  "CLP",
  "COP",
  "PHP",
  "IDR",
  "MYR",
  "VND",
  "AED",
  "SAR",
  "QAR",
  "KWD",
  "EGP",
  "NGN",
  "KES",
  "ISK",
  "BGN",
  "HRK",
  "UAH",
  "ARS",
  "PEN",
]);

/** Crypto bases and quotes MetaTrader brokers commonly list as CFDs. */
const CRYPTO = new Set([
  "BTC",
  "XBT",
  "ETH",
  "LTC",
  "XRP",
  "BCH",
  "ADA",
  "SOL",
  "DOT",
  "DOGE",
  "LINK",
  "AVAX",
  "MATIC",
  "BNB",
  "TRX",
  "XLM",
  "ATOM",
  "UNI",
  "ETC",
  "FIL",
  "NEAR",
  "ALGO",
  "APT",
  "ARB",
  "OP",
  "SHIB",
  "PEPE",
  "TON",
  "SUI",
  "USDT",
  "USDC",
  "DAI",
]);

/**
 * Index names, matched exactly against the suffix-stripped core.
 *
 * Indices have no decomposable base and quote at all — `US30` is not thirty of
 * anything — so they are recognised by name and left whole. The list is the union of
 * what the major MT brokers call the same twenty indices, which is why there are
 * four spellings of the German 40 and three of the S&P.
 */
const INDICES = new Set([
  "US30",
  "US100",
  "US500",
  "US2000",
  "USTEC",
  "USTECH",
  "NAS100",
  "NASDAQ",
  "SPX500",
  "SP500",
  "SPX",
  "DJI30",
  "DJ30",
  "WS30",
  "DOW",
  "NDX",
  "GER30",
  "GER40",
  "DE30",
  "DE40",
  "DAX",
  "DAX40",
  "EU50",
  "STOXX50",
  "ESP35",
  "UK100",
  "FTSE100",
  "FRA40",
  "CAC40",
  "ITA40",
  "SWI20",
  "NETH25",
  "AEX25",
  "JP225",
  "JPN225",
  "NIKKEI",
  "HK50",
  "HSI",
  "CHINA50",
  "CN50",
  "AUS200",
  "ASX200",
  "VIX",
  "VOLX",
  "USDX",
  "DXY",
]);

/**
 * The suffix separators brokers use, and the shortest core we will believe.
 *
 * The `#` prefix is Pepperstone-style, the `.` suffix is IC Markets and FXPro, `_`
 * is Exness raw spread, `-` is Alpari. A trailing lowercase letter with no separator
 * (`EURUSDm`, `EURUSDz`) is the cent-account convention, and it is only stripped
 * when what remains is a recognisable pair — otherwise `USTECH` would become
 * `USTEC` and `NETH25` would keep its digits but lose its `h`.
 */
const SUFFIX_SEPARATORS = /[._\-/\\]/;

/** What the broker decorated the name with. Kept so the UI can show it if it wants. */
export interface SymbolCore {
  /** The name with the broker's prefix, suffix and separators removed. */
  core: string;
  /** The decoration that was removed, without its separator. "" when there was none. */
  suffix: string;
}

/**
 * Strips a broker's decoration off a symbol name.
 *
 * Order matters: the `#` or `.` prefix goes first, then everything from the first
 * separator onwards, then the bare cent-account letter. Each step is only taken if
 * it leaves something plausible behind, which is what stops the function from
 * eating a symbol whose real name contains a dot.
 */
export function stripSymbolSuffix(providerSymbol: string): SymbolCore {
  const trimmed = providerSymbol.trim();
  const withoutPrefix = trimmed.replace(/^[#.$]+/, "");

  const separator = withoutPrefix.search(SUFFIX_SEPARATORS);
  let core = separator > 0 ? withoutPrefix.slice(0, separator) : withoutPrefix;
  let suffix = separator > 0 ? withoutPrefix.slice(separator + 1) : "";

  // The separator-less cent-account letter: `EURUSDm` -> `EURUSD`, but only when
  // the seven characters are six recognisable ones plus one trailing lowercase.
  const cent = /^([A-Z]{6})([a-z])$/.exec(core);
  if (cent && cent[1] && cent[2] && splitSixLetterPair(cent[1])) {
    core = cent[1];
    suffix = suffix ? `${cent[2]}${suffix}` : cent[2];
  }

  return { core: core.toUpperCase(), suffix };
}

/**
 * Splits six uppercase letters into two known assets, or returns null.
 *
 * Returning null rather than a best guess is the whole point. `USTECH` is six
 * characters and `UST`/`ECH` is not a market; the caller needs to be told that so it
 * can fall through to the index list instead of inventing a currency called ECH.
 */
function splitSixLetterPair(core: string): { base: string; quote: string } | null {
  if (!/^[A-Z]{6}$/.test(core)) return null;
  const base = core.slice(0, 3);
  const quote = core.slice(3);
  const known = (code: string) => FIAT.has(code) || METALS.has(code) || CRYPTO.has(code);
  if (!known(base) || !known(quote)) return null;
  return { base, quote };
}

/* ------------------------------------------------------------------ */
/* Classification                                                      */
/* ------------------------------------------------------------------ */

/**
 * MetaApi's `priceCalculationMode` mapped onto FortaFlow's `InstrumentKind`.
 *
 * This is the broker's own declaration of what the instrument is and it beats every
 * heuristic, so it is consulted first whenever a specification is in hand. Two
 * mappings are lossy and worth naming:
 *
 *  - `SYMBOL_CALC_MODE_FOREX` covers gold and silver at most brokers, because MT
 *    prices them exactly like a currency pair. The metal check below overrides it,
 *    since a trader looking at a metals row does not consider it forex.
 *  - The four exchange modes (`EXCH_STOCKS`, `EXCH_BONDS` and their MOEX variants)
 *    describe genuine exchange-executed equities and bonds, and `InstrumentKind` has
 *    no member for either. They land on `cfd`, which is the union's generic
 *    broker-instrument bucket, and the true mode stays in `Instrument.raw`. Calling
 *    them `spot` was the alternative and was rejected: it would put a Sberbank share
 *    in the same bucket as a BTC/USDT spot pair.
 */
const KIND_BY_CALC_MODE: Partial<Record<MetaApiSymbolCalcMode, InstrumentKind>> = {
  SYMBOL_CALC_MODE_FOREX: "forex",
  SYMBOL_CALC_MODE_FOREX_NO_LEVERAGE: "forex",
  SYMBOL_CALC_MODE_CFDINDEX: "index",
  SYMBOL_CALC_MODE_CFD: "cfd",
  SYMBOL_CALC_MODE_CFDLEVERAGE: "cfd",
  SYMBOL_CALC_MODE_SERV_COLLATERAL: "cfd",
  SYMBOL_CALC_MODE_FUTURES: "future",
  SYMBOL_CALC_MODE_EXCH_FUTURES: "future",
  SYMBOL_CALC_MODE_EXCH_FUTURES_FORTS: "future",
  SYMBOL_CALC_MODE_EXCH_STOCKS: "cfd",
  SYMBOL_CALC_MODE_EXCH_STOCKS_MOEX: "cfd",
  SYMBOL_CALC_MODE_EXCH_BONDS: "cfd",
  SYMBOL_CALC_MODE_EXCH_BONDS_MOEX: "cfd",
  SYMBOL_CALC_MODE_UNKNOWN: "cfd",
};

/** Refines a kind once the assets are known: metals and crypto outrank "forex". */
function refineKind(kind: InstrumentKind, base: string, quote: string): InstrumentKind {
  if (kind !== "forex" && kind !== "cfd") return kind;
  if (METALS.has(base)) return "metal";
  if (CRYPTO.has(base) || CRYPTO.has(quote)) return "crypto";
  if (kind === "cfd" && FIAT.has(base) && FIAT.has(quote)) return "forex";
  return kind;
}

/**
 * `BASE/QUOTE`, with a suffix for anything dated, or the bare core when the symbol
 * does not decompose.
 *
 * The dated form is `BASE/QUOTE:FUT@YYYY-MM-DD` to match what the exchange adapters
 * produce for a quarterly contract, so that a trader holding the same December Brent
 * through a broker and through an exchange sees one grouped row.
 */
function normalise(
  base: string,
  quote: string,
  kind: InstrumentKind,
  core: string,
  expiry?: string,
): string {
  if (!base || !quote) return core;
  const pair = `${base}/${quote}`;
  if (kind !== "future" && kind !== "option") return pair;
  if (!expiry) return `${pair}:FUT`;
  return `${pair}:FUT@${expiry.slice(0, 10)}`;
}

/* ------------------------------------------------------------------ */
/* The two entry points                                               */
/* ------------------------------------------------------------------ */

/**
 * The authoritative path: the broker's own specification for the symbol.
 *
 * `baseCurrency` and `profitCurrency` are what the broker's server says the symbol
 * is priced in, and `marginCurrency` is what margin is charged in — which on a CFD
 * is frequently the account currency and not the quote asset, hence `settle` being
 * populated from it only when the two differ.
 */
export function symbolPartsFromSpecification(spec: MetaApiSymbolSpecification): SymbolParts {
  const { core } = stripSymbolSuffix(spec.symbol);
  const declaredBase = (spec.baseCurrency ?? "").toUpperCase();
  const declaredQuote = (spec.profitCurrency ?? "").toUpperCase();

  // Fall back to the name only where the broker left a field blank, which happens on
  // index and share CFDs at several brokers.
  const guessed = splitSixLetterPair(core);
  const base = declaredBase || guessed?.base || core;
  const quote = declaredQuote || guessed?.quote || "";

  const declaredKind = spec.priceCalculationMode
    ? KIND_BY_CALC_MODE[spec.priceCalculationMode]
    : undefined;
  const kind = refineKind(declaredKind ?? kindByName(core, base, quote), base, quote);

  const settle = (spec.marginCurrency ?? "").toUpperCase();
  const expiry = spec.expirationTime;

  return {
    base,
    quote,
    kind,
    ...(settle && settle !== quote ? { settle } : {}),
    ...(expiry ? { expiry } : {}),
    normalised: normalise(base, quote, kind, core, expiry),
  };
}

/**
 * The fallback path: a symbol string and nothing else.
 *
 * Used for every deal and order, because history names symbols the account may no
 * longer list and asking for a specification per historical symbol would spend the
 * rate-limit budget a backfill needs. It is a heuristic and it is documented as one:
 * where it cannot decompose a name it says so by leaving `quote` empty rather than
 * splitting the name anyway.
 */
export function symbolPartsFromName(providerSymbol: string): SymbolParts {
  const { core } = stripSymbolSuffix(providerSymbol);
  const pair = splitSixLetterPair(core);
  const base = pair?.base ?? core;
  const quote = pair?.quote ?? "";
  const kind = refineKind(kindByName(core, base, quote), base, quote);
  return { base, quote, kind, normalised: normalise(base, quote, kind, core) };
}

/** Kind from the name alone. The index list, then the asset sets, then `cfd`. */
function kindByName(core: string, base: string, quote: string): InstrumentKind {
  if (INDICES.has(core)) return "index";
  if (METALS.has(base)) return "metal";
  if (CRYPTO.has(base) || CRYPTO.has(quote)) return "crypto";
  if (FIAT.has(base) && FIAT.has(quote)) return "forex";
  return "cfd";
}

/**
 * A `SymbolRef` for a row that names a symbol, using a specification when the caller
 * has one cached and the name alone when it does not.
 *
 * Every mapper takes its specifications as a `Map` rather than fetching, so that the
 * mapping layer stays pure and the fetching stays in `client.ts` where the limiter
 * is.
 */
export function symbolRef(
  providerSymbol: string,
  specs?: Map<string, MetaApiSymbolSpecification>,
): { providerSymbol: string; symbol: string; instrumentKind: InstrumentKind } {
  const spec = specs?.get(providerSymbol);
  const parts = spec ? symbolPartsFromSpecification(spec) : symbolPartsFromName(providerSymbol);
  return {
    providerSymbol,
    symbol: parts.normalised || providerSymbol,
    instrumentKind: parts.kind,
  };
}
