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
 * the split is checked against closed vocabularies of assets and index names, and
 * declines to answer when the name matches none of them.
 *
 * Classification is name-based because the name is the only thing that arrives.
 * FortaFlow's own read-only connector reads a local MT5 terminal and publishes four
 * blocks — account, positions, orders and deals — and no symbol specifications at
 * all: no contract size, no digits, no volume step, no trade mode, no calculation
 * mode. Positions, orders and deals each carry `symbol` as a bare string. Nothing
 * upstream can tell this module what the broker believes an instrument is, so
 * nothing here claims to know.
 *
 * That makes every answer below a heuristic over broker-specific spellings rather
 * than an authoritative read. `EURUSD.pro` and `XAUUSD.m` are recognised because
 * their decoration follows a convention several brokers happen to share, not because
 * anything confirmed it, and a broker free to invent a name is free to invent one
 * this file reads wrongly. The failure is therefore kept quiet and small: a name
 * nothing recognises keeps its `providerSymbol` as its `symbol` and lands in the
 * generic `cfd` bucket, so the trade is still recorded faithfully and only its
 * grouping and its label suffer. Precision, contract size and margin currency are
 * left absent rather than guessed, because a fabricated figure is indistinguishable
 * from a real one everywhere downstream of here.
 */

import type { InstrumentKind, SymbolParts, SymbolRef } from "../../core/types.ts";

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
 * Asserts the precedence between kinds once the assets are known.
 *
 * The rule is that a metal outranks forex and crypto outranks both, because MT
 * prices gold and BTC exactly like a currency pair and a trader reading a metals row
 * does not consider it forex. With `kindByName` as the only producer of a kind this
 * step never actually changes an answer — `kindByName` applies the same order — so it
 * is deliberately redundant rather than corrective. It is kept as the single place
 * the precedence is written down, so that a future authoritative source of kinds
 * (a broker declaration, an operator override) can be run through it without the
 * ordering having to be rediscovered and reimplemented at the new call site.
 */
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
 * through a broker and through an exchange sees one grouped row. No MetaTrader caller
 * passes an expiry today, because the connector publishes no expiration field on any
 * of its four blocks; the parameter stays so the grouping key this module emits is
 * generated by the same rule the exchange adapters use rather than a MetaTrader-only
 * variant of it.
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
/* The entry points                                                    */
/* ------------------------------------------------------------------ */

/**
 * The only path: a symbol string and nothing else.
 *
 * Every position, order and deal reaches this function, because a bare `symbol`
 * string is the entirety of what the connector says about the market a row traded.
 * It is a heuristic and it reports itself as one: where it cannot decompose a name it
 * leaves `quote` empty rather than splitting the name anyway, and it never invents a
 * `settle` asset or an `expiry`, both of which stay absent because there is no field
 * on the wire that could have carried them.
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
 * A `SymbolRef` for a row that names a symbol.
 *
 * Spread into a mapped position, order or deal so that every row carrying the same
 * broker spelling resolves the same way. It takes nothing but the string on purpose:
 * a mapper has no other symbol information to give it, and an optional second
 * argument would advertise a richer path that no caller can supply.
 *
 * `symbol` falls back to `providerSymbol` whenever nothing could be normalised, which
 * keeps the field non-empty for the UI while leaving the value plainly the broker's
 * own — an unrecognised name is visibly unrecognised rather than silently reshaped
 * into a pair that was never traded.
 */
export function symbolRef(providerSymbol: string): SymbolRef {
  const parts = symbolPartsFromName(providerSymbol);
  return {
    providerSymbol,
    symbol: parts.normalised || providerSymbol,
    instrumentKind: parts.kind,
  };
}
