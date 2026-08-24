/**
 * Kraken asset and pair naming → `SymbolParts` / `Instrument`.
 *
 * Kraken's naming is the single thing in this provider most likely to be wrong if
 * reasoned about instead of looked up, so every rule below was checked against a live
 * `GET /0/public/Assets` (832 assets) and `GET /0/public/AssetPairs` (1432 pairs).
 *
 * THREE LAYERS OF NAME, ALL REAL, ALL DIFFERENT
 *   internal   `XXBT`, `ZUSD`, `XXBTZUSD`   — the map keys in every response, and what
 *                                             private endpoints echo back
 *   altname    `XBT`,  `USD`,  `XBTUSD`     — Kraken's short form
 *   display    `BTC`,  `USD`,  `BTC/USD`    — what Kraken shows a human
 * `provider_symbol` and `Balance.asset` are stored as the *internal* spelling, always,
 * because those columns are half of a conflict key (`CONFLICT_KEYS.instruments`,
 * `CONFLICT_KEYS.balances`) and a later switch of spelling would not error — it would
 * insert a second row per instrument and quietly double a trader's instrument list.
 * The normalised name travels beside it, never instead of it.
 *
 * WHY `assetVersion=1` IS NOT USED
 * Kraken now accepts `?assetVersion=1`, which returns display names as the keys
 * (`BTC`, `BTC/USD`). It is tempting and it is a trap: the parameter is documented as
 * "only `assetVersion=1` is currently supported", so its behaviour is still moving,
 * and adopting it would change `provider_symbol` for every existing row. The internal
 * names have been stable for a decade. We read internal names and normalise here,
 * where the mapping is visible and testable.
 *
 * WHY THE LEGACY PREFIX IS A CLOSED LIST AND NOT A RULE
 * The obvious rule — "strip a leading `X` or `Z` from a four-letter asset" — is
 * wrong, and wrong in the way that corrupts data silently. Live data has thirteen
 * assets that begin with `X` or `Z` and carry no legacy prefix at all: `XAUT`
 * (Tether Gold), `XION`, `XNAP`, `XTER`, `XU3O8`, `ZAMA`, `ZBCN`, `ZEREBRO`, `ZETA`,
 * `ZEUS`, `ZORA` and the suffixed `XBT.M`, `XTZ.S`. The rule would file a trader's
 * `ZETA` under `ETA` and their `XAUT` gold under `AUT`. So the thirty genuinely
 * prefixed assets are enumerated, and anything not in the list keeps its own name.
 * The list is a fallback: when `/0/public/Assets` has been read, its `altname` field
 * is Kraken's own answer and is preferred over any table in this file.
 */

import type { Instrument, InstrumentKind, SymbolParts } from "../../core/types.ts";

/**
 * Every asset whose internal key is its altname with one legacy letter in front,
 * read off a live `Assets` response by testing `altname === key.slice(1)`.
 *
 * `X` was Kraken's marker for a crypto asset and `Z` for a national currency, under
 * the ISO 4217 convention that reserves an `X` prefix for non-country codes. They
 * stopped applying it to new crypto listings years ago — `SOL`, `DOT` and `USDT` have
 * no prefix — but they are evidently still applying it to new *fiat*: `ZARS`,
 * `ZCLP`, `ZCOP`, `ZGEL`, `ZGHS`, `ZLKR`, `ZUGX`, `ZVND` and `ZXOF` are all here. So
 * this list will go stale on the fiat side, which is precisely why the live `Assets`
 * table overrides it and why `normaliseAsset` returns the input unchanged rather than
 * guessing when it has neither.
 */
export const LEGACY_PREFIXED_ASSETS: readonly string[] = [
  "XETC",
  "XETH",
  "XLTC",
  "XMLN",
  "XREP",
  "XXBT",
  "XXDG",
  "XXLM",
  "XXMR",
  "XXRP",
  "XZEC",
  "ZARS",
  "ZAUD",
  "ZCAD",
  "ZCLP",
  "ZCOP",
  "ZDKK",
  "ZEUR",
  "ZGBP",
  "ZGEL",
  "ZGHS",
  "ZJPY",
  "ZLKR",
  "ZMXN",
  "ZPLN",
  "ZSEK",
  "ZUGX",
  "ZUSD",
  "ZVND",
  "ZXOF",
];

const LEGACY = new Set(LEGACY_PREFIXED_ASSETS);

/**
 * The only two assets whose altname is not the name the rest of the world uses.
 *
 * Not a judgement call: this is Kraken's own answer. `GET /0/public/Assets` keyed by
 * internal name reports `XXBT` with `altname: "XBT"`, and the same call with
 * `?assetVersion=1` keys the identical entry as `BTC`. Comparing altname against
 * display name across all 832 assets yields exactly two differences — `XBT`→`BTC` and
 * `XDG`→`DOGE` — and nothing else, checked rather than assumed.
 *
 * The alias applies to the head of a suffixed asset too, which is why it is applied
 * after the qualifier is split off: `XBT.M` normalises to `BTC` with qualifier `M`,
 * and Kraken's own display keying of that entry is `BTC.M`.
 */
export const ASSET_ALIASES: Readonly<Record<string, string>> = {
  XBT: "BTC",
  XDG: "DOGE",
};

/**
 * A Kraken asset, taken apart.
 *
 * `provider` is what has to go in `Balance.asset` and in the ledger row: the exact
 * string Kraken sent. `normalised` is for display and for summing a portfolio across
 * providers. `qualifier` is the part after the dot, and it is the field that stops a
 * balance sheet from lying — see `earn` below.
 */
export interface KrakenAsset {
  /** Verbatim, as Kraken sent it: `XXBT`, `USDT.F`, `ETH2.S`. */
  provider: string;
  /** Kraken's short form, qualifier stripped: `XBT`, `USDT`, `ETH2`. */
  altname: string;
  /** The industry name, qualifier stripped: `BTC`, `USDT`, `ETH2`. */
  normalised: string;
  /** `F`, `S`, `M`, `B`, `T`, `P`, `HOLD`, `CORE`… or null when there is none. */
  qualifier: string | null;
}

/**
 * Take an asset apart, optionally helped by a live `Assets` response.
 *
 * `altnames` is the `internal key → altname` map built from `/0/public/Assets`. When a
 * key is present there, Kraken's own altname wins over `LEGACY_PREFIXED_ASSETS` — that
 * is what keeps this correct as Kraken adds prefixed fiat.
 *
 * THE QUALIFIER MUST SURVIVE, which is the whole reason this returns four fields
 * rather than a string. Kraken reports the same underlying asset in several wallets at
 * once: live data has `USDT` beside `USDT.F` (earning in Kraken Rewards), `ETH2.S`
 * (staked), `EUR.M` (opt-in rewards), `EUR.HOLD` and `DOT.P`. `CONFLICT_KEYS.balances`
 * is `(user_id, account_id, asset)`, so if `asset` were normalised to `USDT` for both
 * rows the second upsert would overwrite the first and the trader's balance would be
 * short by whatever was earning. The verbatim key goes in `asset`; the normalised head
 * travels alongside for anyone summing across wallets.
 *
 * A leading dot, a trailing dot, or an empty head cannot be normalised into anything
 * meaningful, so the input is handed back unchanged rather than turned into `""`.
 */
export function parseAsset(
  providerAsset: string,
  altnames?: ReadonlyMap<string, string>,
): KrakenAsset {
  const provider = providerAsset;
  const dot = provider.indexOf(".");
  const head = dot > 0 ? provider.slice(0, dot) : provider;
  const qualifier = dot > 0 && dot < provider.length - 1 ? provider.slice(dot + 1) : null;

  if (head === "") {
    return { provider, altname: provider, normalised: provider, qualifier: null };
  }

  // Kraken's own altname first, for the whole key and then for the head, because
  // `Assets` lists both `XXBT` and `XBT.M` as keys in their own right.
  const fromTable = altnames?.get(provider) ?? altnames?.get(head);
  const tableHead = fromTable ? (fromTable.split(".")[0] ?? head) : undefined;
  const altname = tableHead ?? (LEGACY.has(head) ? head.slice(1) : head);
  return {
    provider,
    altname,
    normalised: ASSET_ALIASES[altname] ?? altname,
    qualifier,
  };
}

/** The normalised name alone, for the many call sites that want only that. */
export const normaliseAsset = (
  providerAsset: string,
  altnames?: ReadonlyMap<string, string>,
): string => parseAsset(providerAsset, altnames).normalised;

/**
 * A row of `GET /0/public/AssetPairs`, with the fields this adapter reads named.
 *
 * Every field below was present on a live response; the index signature keeps the rest
 * (`fees`, `leverage_buy`, `margin_call`, `execution_venue`, the position limits) so
 * `raw` is the whole payload and a later question about fee tiers does not need a
 * migration.
 */
export interface KrakenPairRow {
  altname?: string;
  /** `XBT/USD` — the only field that reliably splits base from quote by eye. */
  wsname?: string;
  base?: string;
  quote?: string;
  /** Decimals for the *price*, e.g. 1 on `XXBTZUSD`. Not the asset's own precision. */
  pair_decimals?: number;
  /** Decimals for the *volume*, 8 almost everywhere. */
  lot_decimals?: number;
  /** Minimum order volume, in base currency, as a decimal string. */
  ordermin?: string;
  tick_size?: string;
  /** `online` | `post_only` | `cancel_only` — the three values seen live. */
  status?: string;
  lot_multiplier?: number;
  [key: string]: unknown;
}

/**
 * `BASE/QUOTE`, with no contract suffix, because Kraken Spot has no contracts.
 *
 * `normalisedName` on Binance appends `:PERP` and `:FUT@date`; nothing here ever does,
 * and that is a statement about the API rather than an omission. Every one of the 1432
 * pairs on a live `AssetPairs` response has `aclass_base: "currency"` and there is no
 * expiry, contract size or funding rate anywhere in the payload. Kraken's derivatives
 * live on the Futures API, which is a different host, a different auth scheme and not
 * implemented here — see `descriptor.ts`.
 *
 * Margin does not change this either: a Kraken margin position is leverage applied to a
 * spot pair, so `XXBTZUSD` held on 5x is still `BTC/USD` and still `kind: "spot"`.
 * Inventing a `perp` kind for it would misreport the instrument to every downstream
 * P&L calculation.
 */
export const normalisedName = (base: string, quote: string): string => `${base}/${quote}`;

/** Kraken Spot is spot. See `normalisedName` above for why this is a constant. */
export const SPOT_KIND: InstrumentKind = "spot";

const decimalString = (value: unknown): number | null => {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

/**
 * One pair row → `Instrument`.
 *
 * `active` is true for `online` and `post_only` and false for `cancel_only`. A
 * `post_only` market still accepts (maker) orders and still holds a trader's history;
 * a `cancel_only` market accepts nothing and is on its way to delisting. Collapsing
 * the three into `status === "online"` would grey out eighteen live markets.
 *
 * Precision comes from `pair_decimals`/`lot_decimals` rather than from the assets'
 * own `decimals`, because Kraken's docs say so explicitly on TradesHistory: "costs,
 * fees, prices, and volumes are specified with the precision for the asset pair
 * (`pair_decimals` and `lot_decimals`), not the individual assets' precision
 * (`decimals`)". Using the asset precision would print a BTC price to ten places.
 *
 * `contractSize` is null rather than 1: null means "this is not a contract market",
 * and 1 would read as a contract worth one unit and invite a multiplication.
 */
export function toInstrument(pairKey: string, row: KrakenPairRow): Instrument {
  const [wsBase, wsQuote] = (row.wsname ?? "").split("/");
  const base = parseAsset(row.base ?? wsBase ?? "").normalised;
  const quote = parseAsset(row.quote ?? wsQuote ?? "").normalised;
  return {
    base,
    quote,
    kind: SPOT_KIND,
    normalised: normalisedName(base, quote),
    providerSymbol: pairKey,
    contractSize: null,
    pricePrecision: typeof row.pair_decimals === "number" ? row.pair_decimals : null,
    quantityPrecision: typeof row.lot_decimals === "number" ? row.lot_decimals : null,
    minQuantity: decimalString(row.ordermin),
    active: row.status === "online" || row.status === "post_only",
    raw: row,
  };
}

/**
 * Quote assets, longest first, in both the altname and the legacy internal spelling.
 *
 * Only for the fallback below. It is needed because a Kraken pair key is *not*
 * `base + quote` in general — on live data only 134 of 1432 keys are. `XXBTZUSD` is
 * `XXBT` + `ZUSD` (internal + internal) while `AAVEUSD` is `AAVE` + `USD` (altname +
 * altname) with `base: "AAVE", quote: "ZUSD"`. There is no rule that covers both, so
 * a key that is not in the table is split on the longest quote suffix that matches.
 *
 * The list is every distinct quote on a live `AssetPairs` response — 23 of them —
 * plus the legacy internal form of the nine that have one. Ordered longest first so
 * `USDT` is tried before `USD` and `MATICUSDT` does not come out as `MATICT/USD`.
 */
const QUOTE_SUFFIXES: readonly string[] = [
  "ZUSD",
  "ZEUR",
  "ZGBP",
  "ZAUD",
  "ZCAD",
  "ZJPY",
  "XXBT",
  "XETH",
  "PYUSD",
  "RLUSD",
  "EUROP",
  "USDT",
  "USDC",
  "EURC",
  "USD1",
  "AUSD",
  "USDD",
  "USDQ",
  "USDR",
  "FIDD",
  "USD",
  "EUR",
  "GBP",
  "AUD",
  "CAD",
  "JPY",
  "CHF",
  "XBT",
  "ETH",
  "SOL",
  "DAI",
];

/**
 * A pair key we have no metadata for, split as best we can.
 *
 * Reached only for a market that appears in a fill or an order but no longer appears
 * in `AssetPairs` — a delisted pair. A best guess beats a hole in a trader's history,
 * and the verbatim key is preserved in `providerSymbol` either way, so nothing is lost
 * if the guess is imperfect.
 */
export function parsePairShape(pairKey: string): SymbolParts {
  // A slash form can only be `wsname`, and that one is unambiguous.
  if (pairKey.includes("/")) {
    const [rawBase = pairKey, rawQuote = ""] = pairKey.split("/");
    const base = parseAsset(rawBase).normalised;
    const quote = parseAsset(rawQuote).normalised;
    return { base, quote, kind: SPOT_KIND, normalised: normalisedName(base, quote) };
  }
  const suffix = QUOTE_SUFFIXES.find(
    (candidate) => pairKey.endsWith(candidate) && pairKey.length > candidate.length,
  );
  const base = parseAsset(suffix ? pairKey.slice(0, pairKey.length - suffix.length) : pairKey)
    .normalised;
  const quote = suffix ? parseAsset(suffix).normalised : "";
  return {
    base,
    quote,
    kind: SPOT_KIND,
    normalised: quote ? normalisedName(base, quote) : base,
  };
}

/**
 * The pair table every mapper in this provider consults.
 *
 * Keyed on both the internal name and the altname, because the two are not
 * interchangeable and a private endpoint can echo either: `TradesHistory` responses
 * carry `pair: "XXBTZUSD"`, while an order's `descr.pair` has been observed as the
 * altname. Indexing both means a mapper never has to know which it is holding.
 *
 * Also keyed on `wsname`, so that a symbol arriving in the slash form resolves to the
 * same instrument rather than falling through to `parsePairShape`.
 */
export class KrakenSymbolTable {
  private readonly byName = new Map<string, Instrument>();
  private readonly assetAltnames = new Map<string, string>();

  /** Rows from `AssetPairs`, as the `result` object: internal key → row. */
  addPairs(result: Record<string, KrakenPairRow>): this {
    for (const [pairKey, row] of Object.entries(result)) {
      if (!row) continue;
      const instrument = toInstrument(pairKey, row);
      this.byName.set(pairKey, instrument);
      if (row.altname) this.byName.set(row.altname, instrument);
      if (row.wsname) this.byName.set(row.wsname, instrument);
    }
    return this;
  }

  /** Rows from `Assets`, so `parseAsset` can use Kraken's own altnames. */
  addAssets(result: Record<string, { altname?: string }>): this {
    for (const [key, row] of Object.entries(result)) {
      if (row?.altname) this.assetAltnames.set(key, row.altname);
    }
    return this;
  }

  /** The altname map, for passing to `parseAsset` from a mapper. */
  get altnames(): ReadonlyMap<string, string> {
    return this.assetAltnames;
  }

  get(pairKey: string): Instrument | undefined {
    return this.byName.get(pairKey);
  }

  /** Deduplicated, because `addPairs` indexes each instrument under three names. */
  instruments(): Instrument[] {
    return [...new Set(this.byName.values())];
  }

  get size(): number {
    return this.instruments().length;
  }

  parse(pairKey: string): SymbolParts {
    const known = this.get(pairKey);
    if (!known) return parsePairShape(pairKey);
    const { base, quote, kind, normalised } = known;
    return { base, quote, kind, normalised };
  }

  /** The normalised name alone — what `SymbolRef.symbol` wants. */
  symbol(pairKey: string): string {
    return this.parse(pairKey).normalised;
  }
}







