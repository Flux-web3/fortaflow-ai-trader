/**
 * Which provider serves which instrument, and under what ticker.
 *
 * FortaFlow talks in trader notation — "EUR/USD", "XAU/USD", "US100". No provider
 * uses that, and they disagree with each other: the same gold spot is "XAUUSD=X"
 * to Yahoo, "GC=F" as a futures contract, and absent from Binance entirely. This
 * file is the single place that knows the translations, so the engine, the UI and
 * the adapters can all keep speaking trader notation.
 *
 * Two providers, chosen because neither needs an API key or a signup:
 *
 *  - Binance for crypto. Free, no key, minute bars going back years, and the
 *    deepest spot liquidity in the asset class — so its prices are the closest
 *    thing to a reference for a crypto backtest.
 *  - Yahoo for everything else: forex, metals, indices, equities. Free, no key,
 *    decades of daily bars, and intraday back far enough for MVP (see the note on
 *    window limits in yahoo.ts).
 *
 * Neither is a substitute for a paid feed at execution-grade resolution, and the
 * app says so on the backtest — Yahoo intraday in particular is consolidated
 * rather than tick-accurate. What they are is real, which the previous engine's
 * Math.random() was not, and free, which means a trader can validate a strategy
 * before deciding whether the product is worth paying a data bill for.
 */

export type ProviderId = "binance" | "yahoo";

export interface Resolved {
  provider: ProviderId;
  /** The provider's own ticker. */
  ticker: string;
  /** What to show the trader when naming the price source. */
  sourceLabel: string;
  /**
   * A standing caveat about the mapping itself, shown on every run of this
   * instrument.
   *
   * Distinct from the window notice in index.ts, which is about the dates asked
   * for. This one is about the instrument: when the closest free series is not
   * the thing the trader named — gold futures standing in for gold spot — the
   * substitution has to travel with the data rather than being buried in a
   * label nobody reads. A backtest that quietly measured a different contract
   * is the exact failure this file's own docblock warns about.
   */
  notice?: string;
}

/**
 * Explicit mappings, for the instruments where a guess would be wrong.
 *
 * Keyed on the uppercased instrument with separators stripped, so "EUR/USD",
 * "EURUSD" and "eur/usd" all land on the same row.
 */
const EXPLICIT: Record<string, Resolved> = {
  // Crypto. Binance quotes in USDT rather than USD; the difference is a fraction
  // of a percent and USDT pairs are where the volume actually is.
  BTCUSD: { provider: "binance", ticker: "BTCUSDT", sourceLabel: "Binance BTC/USDT" },
  ETHUSD: { provider: "binance", ticker: "ETHUSDT", sourceLabel: "Binance ETH/USDT" },
  SOLUSD: { provider: "binance", ticker: "SOLUSDT", sourceLabel: "Binance SOL/USDT" },
  XRPUSD: { provider: "binance", ticker: "XRPUSDT", sourceLabel: "Binance XRP/USDT" },
  BTCUSDT: { provider: "binance", ticker: "BTCUSDT", sourceLabel: "Binance BTC/USDT" },
  ETHUSDT: { provider: "binance", ticker: "ETHUSDT", sourceLabel: "Binance ETH/USDT" },

  /*
   * Metals, pointed at the COMEX futures contract rather than spot.
   *
   * Spot was the intent and it is still the right instrument — XAU/USD is what a
   * retail MT5 account trades, and what the trader's own fills compare to. But
   * "XAUUSD=X" and "XAGUSD=X" both return 404 "No data found, symbol may be
   * delisted" from Yahoo, so the previous mapping produced no bars at all for
   * either metal. A silent 404 on gold is worse than a disclosed substitution.
   *
   * Nothing free serves spot metals honestly. Yahoo does list "XAU-USD" and it
   * answers 200, which makes it look like the obvious fix — it is not. Its
   * metadata says instrumentType CRYPTOCURRENCY with a price around 1e-11: some
   * token that happens to be called XAU. Mapping to it would have backtested
   * gold against a dead coin's tape and every number would have looked fine.
   *
   * So: futures, named as futures, with the caveat attached to the data. Gold
   * futures track spot within roughly a percent, but they carry contango and a
   * quarterly contract roll that spot does not, and both show up as price action
   * a spot strategy never saw.
   */
  XAUUSD: {
    provider: "yahoo",
    ticker: "GC=F",
    sourceLabel: "COMEX gold futures (GC=F)",
    notice:
      "Gold is priced from the COMEX futures contract, not spot XAU/USD — no free spot " +
      "series is available. Futures track spot closely but carry contango and a quarterly " +
      "contract roll, so treat entries near a roll date with suspicion.",
  },
  XAGUSD: {
    provider: "yahoo",
    ticker: "SI=F",
    sourceLabel: "COMEX silver futures (SI=F)",
    notice:
      "Silver is priced from the COMEX futures contract, not spot XAG/USD — no free spot " +
      "series is available. Futures track spot closely but carry contango and a quarterly " +
      "contract roll, so treat entries near a roll date with suspicion.",
  },

  // Indices, under the CFD names brokers use. Yahoo has no CFD, so these point at
  // the underlying cash index — which tracks the CFD closely but not at the open,
  // where the CFD keeps trading and the index does not.
  US100: { provider: "yahoo", ticker: "^NDX", sourceLabel: "Yahoo Nasdaq 100 (^NDX)" },
  NAS100: { provider: "yahoo", ticker: "^NDX", sourceLabel: "Yahoo Nasdaq 100 (^NDX)" },
  NAS: { provider: "yahoo", ticker: "^NDX", sourceLabel: "Yahoo Nasdaq 100 (^NDX)" },
  US500: { provider: "yahoo", ticker: "^GSPC", sourceLabel: "Yahoo S&P 500 (^GSPC)" },
  SPX500: { provider: "yahoo", ticker: "^GSPC", sourceLabel: "Yahoo S&P 500 (^GSPC)" },
  US30: { provider: "yahoo", ticker: "^DJI", sourceLabel: "Yahoo Dow 30 (^DJI)" },
  GER40: { provider: "yahoo", ticker: "^GDAXI", sourceLabel: "Yahoo DAX (^GDAXI)" },
  DE40: { provider: "yahoo", ticker: "^GDAXI", sourceLabel: "Yahoo DAX (^GDAXI)" },
  UK100: { provider: "yahoo", ticker: "^FTSE", sourceLabel: "Yahoo FTSE 100 (^FTSE)" },
  JP225: { provider: "yahoo", ticker: "^N225", sourceLabel: "Yahoo Nikkei 225 (^N225)" },
};

/** The 8 majors plus the currencies that appear in common crosses. */
const CURRENCIES = new Set([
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
  "MXN",
  "ZAR",
  "TRY",
  "SGD",
  "HKD",
  "CNH",
  "PLN",
]);

const CRYPTO_BASES = new Set([
  "BTC",
  "ETH",
  "SOL",
  "XRP",
  "ADA",
  "DOGE",
  "AVAX",
  "LINK",
  "DOT",
  "MATIC",
  "LTC",
  "BNB",
]);

const normalise = (instrument: string) => instrument.toUpperCase().replace(/[^A-Z0-9^=]/g, "");

/**
 * The provider and ticker for an instrument, or null if nothing here can serve it.
 *
 * Returning null rather than guessing is deliberate. A wrong guess produces a
 * backtest full of real-looking numbers computed from the wrong instrument's
 * prices, which is worse than no backtest — the trader has no way to notice.
 */
export function resolveSymbol(instrument: string): Resolved | null {
  const key = normalise(instrument);
  if (!key) return null;

  const explicit = EXPLICIT[key];
  if (explicit) return explicit;

  // A caller that already knows the provider's notation — "^FTSE", "EURUSD=X",
  // "AAPL". Passed through, because the alternative is refusing tickers Yahoo
  // would have served perfectly well.
  if (key.startsWith("^") || key.endsWith("=X") || key.endsWith("=F")) {
    return { provider: "yahoo", ticker: key, sourceLabel: `Yahoo ${key}` };
  }

  if (key.length === 6) {
    const base = key.slice(0, 3);
    const quote = key.slice(3);

    // Forex, including crosses. Yahoo's convention is base+quote+"=X".
    if (CURRENCIES.has(base) && CURRENCIES.has(quote)) {
      return {
        provider: "yahoo",
        ticker: `${key}=X`,
        sourceLabel: `Yahoo ${base}/${quote}`,
      };
    }

    // Crypto against a fiat or stable quote, routed to Binance's USDT pair —
    // there is no BTCUSD spot book on Binance, and USDT is the liquid equivalent.
    if (CRYPTO_BASES.has(base) && (quote === "USD" || quote === "USDT" || quote === "USDC")) {
      return {
        provider: "binance",
        ticker: `${base}USDT`,
        sourceLabel: `Binance ${base}/USDT`,
      };
    }
  }

  // 7-letter crypto pairs like "BTCUSDT" that the length check above misses.
  if (key.endsWith("USDT") && CRYPTO_BASES.has(key.slice(0, -4))) {
    return { provider: "binance", ticker: key, sourceLabel: `Binance ${key}` };
  }

  // Anything alphabetic and short enough to be an equity ticker. Yahoo covers
  // these, and a wrong ticker there fails loudly with "symbol not found" rather
  // than returning someone else's prices.
  if (/^[A-Z]{1,5}$/.test(key)) {
    return { provider: "yahoo", ticker: key, sourceLabel: `Yahoo ${key}` };
  }

  return null;
}
