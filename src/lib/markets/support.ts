/**
 * Market interest is not instrument support.
 *
 * A trader can say in onboarding or Settings that they are interested in forex, crypto,
 * indices, metals, equities, futures or anything else. That is a statement about the
 * trader. It says nothing about what this application can test, and the product must
 * never let one read as the other. This module is the single place that says, per
 * instrument, four separate things:
 *
 *   1. `mvpBacktestable` — inside the MVP's crypto/forex boundary, so a run of it is
 *      in scope for MVP validation.
 *   2. `dataSource` — which free public provider the market-data function would call
 *      for it today (supabase/functions/market-data/symbols.ts). Having a source is not
 *      the same as being in scope.
 *   3. `dataRightsApproved` — whether commercial use of that provider's data has been
 *      approved. No licensing decision has been made, so this is false for every
 *      instrument; it is a field so the answer has somewhere to go when it exists.
 *   4. its market category, so an interest can be matched to what exists.
 *
 * Metals (XAU/USD) and indices (US100) have a data source but sit outside the MVP
 * boundary: they stay selectable in the backtest form, where they always were, and are
 * labelled as outside MVP coverage rather than silently enabled or silently removed.
 */

export type MarketCategory = "Forex" | "Crypto" | "Metals" | "Indices";

export interface InstrumentSupport {
  instrument: string;
  market: MarketCategory;
  /** Inside the MVP crypto/forex boundary. */
  mvpBacktestable: boolean;
  /** The provider the market-data function uses today, or null if none. */
  dataSource: "Binance (public market data)" | "Yahoo Finance (public chart data)" | null;
  /** Commercial data rights approved. No decision has been made: always false. */
  dataRightsApproved: false;
}

export const INSTRUMENT_SUPPORT: readonly InstrumentSupport[] = [
  {
    instrument: "EUR/USD",
    market: "Forex",
    mvpBacktestable: true,
    dataSource: "Yahoo Finance (public chart data)",
    dataRightsApproved: false,
  },
  {
    instrument: "GBP/USD",
    market: "Forex",
    mvpBacktestable: true,
    dataSource: "Yahoo Finance (public chart data)",
    dataRightsApproved: false,
  },
  {
    instrument: "USD/JPY",
    market: "Forex",
    mvpBacktestable: true,
    dataSource: "Yahoo Finance (public chart data)",
    dataRightsApproved: false,
  },
  {
    instrument: "BTC/USD",
    market: "Crypto",
    mvpBacktestable: true,
    dataSource: "Binance (public market data)",
    dataRightsApproved: false,
  },
  {
    instrument: "ETH/USD",
    market: "Crypto",
    mvpBacktestable: true,
    dataSource: "Binance (public market data)",
    dataRightsApproved: false,
  },
  {
    instrument: "XAU/USD",
    market: "Metals",
    mvpBacktestable: false,
    dataSource: "Yahoo Finance (public chart data)",
    dataRightsApproved: false,
  },
  {
    instrument: "US100",
    market: "Indices",
    mvpBacktestable: false,
    dataSource: "Yahoo Finance (public chart data)",
    dataRightsApproved: false,
  },
];

/** The markets a trader may say they are interested in. Interest only. */
export const MARKET_INTEREST_OPTIONS = [
  "Forex",
  "Crypto",
  "Indices",
  "Metals",
  "Equities",
  "Futures",
] as const;

export function instrumentSupport(instrument: string): InstrumentSupport | undefined {
  return INSTRUMENT_SUPPORT.find((entry) => entry.instrument === instrument);
}

/** What the app can actually do for one market of interest, in one honest sentence. */
export function interestCoverage(market: string): {
  market: string;
  mvpInstruments: string[];
  outsideMvpInstruments: string[];
  summary: string;
} {
  const entries = INSTRUMENT_SUPPORT.filter((entry) => entry.market === market);
  const mvpInstruments = entries.filter((e) => e.mvpBacktestable).map((e) => e.instrument);
  const outsideMvpInstruments = entries.filter((e) => !e.mvpBacktestable).map((e) => e.instrument);
  const summary =
    mvpInstruments.length > 0
      ? `Backtestable in the MVP: ${mvpInstruments.join(", ")}.`
      : outsideMvpInstruments.length > 0
        ? `Outside MVP coverage: ${outsideMvpInstruments.join(", ")} can be run, but are not part of MVP validation.`
        : "Not supported for backtesting. Your interest is saved; it does not enable any instrument.";
  return { market, mvpInstruments, outsideMvpInstruments, summary };
}

/**
 * Tickers and names of instruments FortaFlow cannot backtest at all. When a description
 * names one, the parser must not fall back to EUR/USD as if nothing had been said.
 */
export const UNSUPPORTED_INSTRUMENT_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern: /\b(aapl|apple|tsla|tesla|msft|nvda|amzn|meta|googl?)\b/i,
    label: "single-stock equities",
  },
  {
    pattern: /\b(spx|s&p\s*500|sp500|us500|dow|us30|dax|ger40|ftse|uk100|nikkei|jp225)\b/i,
    label: "stock indices other than US100",
  },
  { pattern: /\b(wti|brent|crude|oil|natgas|natural gas)\b/i, label: "energy futures" },
  { pattern: /\b(xag|silver|platinum|copper)\b/i, label: "metals other than gold" },
  {
    pattern: /\b(es|nq|ym|cl|gc)\s*(futures?|contract|[fghjkmnquvxz]\d{1,2})\b/i,
    label: "futures contracts",
  },
  {
    pattern: /\b(sol|xrp|ada|doge|bnb|avax|dot|matic|link)\b/i,
    label: "crypto other than BTC and ETH",
  },
];

export function unsupportedInstrumentMentions(text: string): { phrase: string; label: string }[] {
  const found: { phrase: string; label: string }[] = [];
  for (const { pattern, label } of UNSUPPORTED_INSTRUMENT_PATTERNS) {
    const match = pattern.exec(text);
    if (match) found.push({ phrase: match[0], label });
  }
  return found;
}

/**
 * The supported instruments a description names, in the order they first appear. One
 * table, used by the parser (to choose and to notice a conflict) and by the review (to
 * report it), so the two cannot disagree.
 */
const NAMED_INSTRUMENTS: readonly { pattern: RegExp; instrument: string }[] = [
  { pattern: /\b(btc|bitcoin|xbt)\b/i, instrument: "BTC/USD" },
  { pattern: /\b(eth|ethereum|ether)\b/i, instrument: "ETH/USD" },
  { pattern: /\b(eur\s*\/?\s*usd|eurusd|euro\s*dollar)\b/i, instrument: "EUR/USD" },
  { pattern: /\b(gbp\s*\/?\s*usd|gbpusd|cable)\b/i, instrument: "GBP/USD" },
  { pattern: /\b(usd\s*\/?\s*jpy|usdjpy|dollar\s*yen)\b/i, instrument: "USD/JPY" },
  { pattern: /\b(xau(\s*\/?\s*usd)?|gold)\b/i, instrument: "XAU/USD" },
  {
    pattern: /\b(us100|us\s*100|nas\s*100|nas100|nasdaq(\s*100)?|ndx|nas)\b/i,
    instrument: "US100",
  },
];

export function instrumentsNamedIn(text: string): string[] {
  return NAMED_INSTRUMENTS.map(({ pattern, instrument }) => ({
    instrument,
    at: text.search(pattern),
  }))
    .filter((hit) => hit.at >= 0)
    .sort((x, y) => x.at - y.at)
    .map((hit) => hit.instrument);
}
